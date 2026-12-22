package server

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"github.com/lib/pq"
	"github.com/redis/go-redis/v9"
	"math"
	"slices"
	"strconv"
	"strings"
	"time"
)

type snapshot struct {
	data []byte
	at   int64
}

const staleWindowMs = 30 * 60 * 1000
const maxRankSnapshots = 128

func (st *statistics) remember(name, key string, item snapshot, now int64) {
	if item.at <= now-staleWindowMs {
		return
	}
	st.mu.Lock()
	defer st.mu.Unlock()
	if name == "overview" {
		if item.at >= st.overview.at {
			st.overview = item
		}
		return
	}
	if old, ok := st.last[key]; ok && old.at >= item.at {
		return
	}
	var oldest string
	for k, v := range st.last {
		if v.at <= now-staleWindowMs {
			delete(st.last, k)
			continue
		}
		if oldest == "" || v.at < st.last[oldest].at {
			oldest = k
		}
	}
	if _, exists := st.last[key]; !exists && len(st.last) >= maxRankSnapshots {
		delete(st.last, oldest)
	}
	st.last[key] = item
}

func (st *statistics) fallback(name, key string, now int64) []byte {
	st.mu.Lock()
	defer st.mu.Unlock()
	old := st.last[key]
	if name == "overview" {
		old = st.overview
	}
	if old.at > now-staleWindowMs {
		return old.data
	}
	return nil
}

func (q *request) panel() result {
	today := dayOf(q.now)
	params := map[string]string{}
	errCode := "web_stats_temporarily_unavailable"
	staleAllowed := true
	switch q.name {
	case "leaderboard":
		params["sort"] = "submissions"
		if q.has("sort") {
			params["sort"] = q.v("sort")
		}
		if !slices.Contains([]string{"submissions", "skips", "saved"}, params["sort"]) || q.has("category") && !q.C.Categories[q.v("category")].Enabled {
			return problem(400, "invalid_leaderboard_query")
		}
		if q.has("category") {
			params["category"] = q.v("category")
		}
		for k, def := range map[string]int{"page": 1, "limit": 20} {
			n := def
			if q.has(k) {
				n, _ = strconv.Atoi(q.v(k))
				if n < 1 || text(n) != q.v(k) || k == "page" && n > 10000 || k == "limit" && n > 50 {
					return problem(400, "invalid_leaderboard_query")
				}
			}
			params[k] = text(n)
		}
	case "contributionstats":
		staleAllowed = false
		errCode = "stats_temporarily_unavailable"
		year := today[:4]
		if q.has("year") {
			year = q.v("year")
		}
		y, e := strconv.Atoi(year)
		if e != nil || y < 2020 || len(year) != 4 || year > today[:4] || !userRE.MatchString(q.v("publicUserID")) || q.has("fields") && q.v("fields") != "calendar" {
			return problem(400, "invalid_contribution_query")
		}
		params["year"] = year
		params["publicUserID"] = q.v("publicUserID")
		if q.has("fields") {
			params["fields"] = "calendar"
		}
	case "communitystats":
		staleAllowed = false
		errCode = "community_stats_temporarily_unavailable"
	}
	if q.C.Mode == "mirror" {
		return q.mirror.proxy(q, params)
	}
	st := q.stats
	key := "go:stats:" + q.name + ":" + sha(q.C.rollupID()+string(encode(params)))
	bucket := q.now / 300000
	end := (bucket + 1) * 300000
	data := q.cached(q.ctx, key+":"+text(bucket), time.Duration(end-q.now)*time.Millisecond, func() []byte {
		if q.name == "leaderboard" {
			if page := q.redisRanking(params); page != nil {
				return encode(page)
			}
		}
		st.mu.Lock()
		retry := st.retry[q.name]
		st.mu.Unlock()
		pool := q.privateDB.Stats()
		if retry > q.now || pool.InUse >= pool.MaxOpenConnections {
			return nil
		}
		select {
		case st.readers <- struct{}{}:
			defer func() { <-st.readers }()
		default:
			return nil
		}
		var data []byte
		e := guard(func() error {
			tx, e := q.privateDB.BeginTx(q.ctx, &sql.TxOptions{ReadOnly: true, Isolation: sql.LevelRepeatableRead})
			must(e)
			defer tx.Rollback()
			sub := *q
			sub.d = tx
			sub.exec("SET LOCAL statement_timeout='10s'")
			rolled := q.C.rolls()
			if rolled && sub.one(`SELECT 1 FROM private.statistics_rollup_state WHERE id AND ready AND identity=$1 AND refreshed_at BETWEEN $2 AND $3`, q.C.rollupID(), q.now-300000, q.now) == nil {
				return nil
			}
			var m M
			switch q.name {
			case "contributionstats":
				m = sub.contribution(params, rolled)
			case "communitystats":
				m = sub.community(rolled)
			default:
				m = sub.website(params, rolled)
			}
			data = encode(m)
			return tx.Commit()
		})
		if e != nil || data == nil {
			if staleAllowed {
				st.mu.Lock()
				st.retry[q.name] = q.now + 5000
				st.mu.Unlock()
			}
			return nil
		}
		return data
	})
	if len(data) == 0 {
		if staleAllowed {
			if old := st.fallback(q.name, key, q.now); len(old) > 0 {
				return ok(old)
			}
		}
		q.w.Header().Set("Retry-After", "5")
		return problem(503, errCode)
	}
	if staleAllowed {
		var meta struct{ GeneratedAt string }
		if json.Unmarshal(data, &meta) == nil {
			ts, _ := time.Parse(time.RFC3339Nano, meta.GeneratedAt)
			st.remember(q.name, key, snapshot{data, ts.UnixMilli()}, q.now)
		}
	}
	q.cacheFor((end - time.Now().UnixMilli()) / 1000)
	return ok(data)
}
func (q *request) website(p map[string]string, rolled bool) M {
	today := dayOf(q.now)
	start := midnight(today) - 13*dayMS
	first := dayOf(start)
	var all []M
	if rolled && q.name == "leaderboard" {
		return q.rankPage(p)
	}
	if rolled {
		all = q.all(query("overview"), first, today)
	} else {
		all = q.all(query("rawStats"), start, q.C.MaxRewardTimePerSegmentInSeconds, q.now)
	}
	var total M
	users, categories := []M{}, []M{}
	byDate := map[string]any{}
	contributors := 0
	for _, r := range all {
		switch int(num(r["kind"])) {
		case 7:
			total = r
		case 5:
			categories = append(categories, pick(r, "category segments"))
		case 6:
			byDate[str(r, "date")] = r["segments"]
		case 3, 1:
			if num(r["kind"]) == 3 {
				contributors++
				if p["category"] != "" {
					continue
				}
			} else if str(r, "category") != p["category"] {
				continue
			}
			uid := str(r, "userID")
			name := strings.TrimSpace(str(r, "userName"))
			if name == "" {
				name = uid
			}
			users = append(users, M{"publicUserID": uid, "userName": name, "submissions": r["segments"], "skips": r["skips"], "savedMs": r["savedMs"]})
		}
	}
	if q.name == "leaderboard" {
		return q.ranking(p, users)
	}
	if total["contributors"] != nil {
		contributors = int(num(total["contributors"]))
	}
	sortRows(categories, "segments", "", "category")
	impact := map[string]M{}
	var daily []M
	if rolled {
		daily = q.all(query("history"), first, today)
	} else {
		daily = q.all(query("rawHistory"), q.now, first, today)
	}
	for _, r := range daily {
		impact[str(r, "date")] = r
	}
	history := []M{}
	for d := start; d <= midnight(today); d += dayMS {
		k := dayOf(d)
		history = append(history, M{"date": k, "submissions": num(byDate[k]), "skips": impact[k]["skips"], "savedMs": impact[k]["savedMs"]})
	}
	totals := pick(total, "segments skips savedMs videos")
	totals["contributors"] = contributors
	return M{"apiVersion": 1, "generatedAt": iso(q.now), "totals": totals, "categories": categories, "history": history}
}
func (q *request) rankPage(p map[string]string) M {
	const sortedSetLimit = 500
	// Column names can only come from this fixed list.
	metric := map[string]string{"skips": "skips", "saved": "saved_ms", "submissions": "submissions"}[p["sort"]]
	page, _ := strconv.Atoi(p["page"])
	limit, _ := strconv.Atoi(p["limit"])
	data := q.all(fmt.Sprintf(query("rankPage"), metric, metric), p["category"], limit, (page-1)*limit, sortedSetLimit)
	total := int(num(data[0]["total"]))
	if data[0]["publicUserID"] == nil {
		data = []M{}
	}
	for _, r := range data {
		delete(r, "total")
	}
	if total <= sortedSetLimit {
		return q.ranking(p, data)
	}
	return rankResult(p, total, q.now, data)
}

func (q *request) rankKey(p map[string]string) string {
	return "go:rank:v2:" + text(q.now/300000) + ":" + p["category"] + ":" + p["sort"] + ":" + q.C.rollupID()
}
func rankResult(p map[string]string, total int, at int64, list []M) M {
	page, _ := strconv.Atoi(p["page"])
	limit, _ := strconv.Atoi(p["limit"])
	for i, r := range list {
		r["rank"] = (page-1)*limit + i + 1
	}
	return M{"apiVersion": 1, "generatedAt": iso(at), "sort": p["sort"], "category": nullable(p["category"]), "rows": list, "pagination": M{"page": page, "limit": limit, "total": total, "totalPages": (total + limit - 1) / limit}}
}
func (q *request) redisRanking(p map[string]string) M {
	if q.redis == nil || !q.C.Statistics.RedisLeaderboardEnabled {
		return nil
	}
	page, _ := strconv.Atoi(p["page"])
	limit, _ := strconv.Atoi(p["limit"])
	start := (page - 1) * limit
	key := q.rankKey(p)
	pipe := q.redis.Pipeline()
	count := pipe.ZCard(q.ctx, key)
	chunk := pipe.ZRange(q.ctx, key, int64(start), int64(start+limit-1))
	if _, e := pipe.Exec(q.ctx); e != nil || count.Val() == 0 {
		return nil
	}
	list := []M{}
	for _, v := range chunk.Val() {
		_, data, ok := strings.Cut(v, ":")
		if !ok {
			return nil
		}
		var r M
		if json.Unmarshal([]byte(data), &r) != nil {
			return nil
		}
		list = append(list, r)
	}
	return rankResult(p, int(count.Val()), q.now, list)
}
func (q *request) ranking(p map[string]string, users []M) M {
	metric := p["sort"]
	if metric == "saved" {
		metric = "savedMs"
	}
	page, _ := strconv.Atoi(p["page"])
	limit, _ := strconv.Atoi(p["limit"])
	start := (page - 1) * limit
	if q.redis != nil && q.C.Statistics.RedisLeaderboardEnabled && len(users) > 0 {
		key := q.rankKey(p)
		tmp := key + ":" + uuid()
		for i := 0; i < len(users); i += 500 {
			entries := []redis.Z{}
			for _, r := range users[i:min(len(users), i+500)] {
				entries = append(entries, redis.Z{Score: -num(r[metric]), Member: str(r, "publicUserID") + ":" + string(encode(r))})
			}
			_, e := q.redis.TxPipelined(q.ctx, func(pipe redis.Pipeliner) error {
				pipe.ZAdd(q.ctx, tmp, entries...)
				pipe.Expire(q.ctx, tmp, 5*time.Minute)
				return nil
			})
			if e != nil {
				break
			}
		}
		if int(q.redis.ZCard(q.ctx, tmp).Val()) == len(users) {
			renamed, _ := q.redis.RenameNX(q.ctx, tmp, key).Result()
			if !renamed {
				q.redis.Del(q.ctx, tmp)
			}
			if data := q.redisRanking(p); data != nil {
				return data
			}
		} else {
			q.redis.Del(q.ctx, tmp)
		}
	}
	sortRows(users, metric, "", "publicUserID")
	return rankResult(p, len(users), q.now, users[min(start, len(users)):min(start+limit, len(users))])
}
func (q *request) community(rolled bool) M {
	today := dayOf(q.now)
	var totals M
	if rolled {
		totals = q.one(query("community"), today)
		if totals == nil {
			totals = M{"skips": 0, "savedMs": 0, "contributors": 0}
		}
	} else {
		totals = q.one(query("rawCommunity"), today)
	}
	saved := q.all(query("communitySaved"), today)
	submitted := q.all(query("communitySubmissions"), midnight(today), q.now)
	segments := q.all(query("communitySegments"), today)
	for _, s := range segments {
		normalizeVideo(s)
	}
	uids := make([]string, 0, len(saved)+len(submitted))
	seenUID := make(map[string]bool, len(saved)+len(submitted))
	for _, a := range [][]M{saved, submitted} {
		for _, s := range a {
			if uid := str(s, "publicUserID"); uid != "" && !seenUID[uid] {
				seenUID[uid] = true
				uids = append(uids, uid)
			}
		}
	}
	names := make(map[string]string, len(uids))
	if len(uids) > 0 {
		for _, r := range q.all(`SELECT "userID","userName" FROM "userNames" WHERE "userID"=ANY($1::text[])`, pq.Array(uids)) {
			names[str(r, "userID")] = str(r, "userName")
		}
	}
	for _, a := range [][]M{saved, submitted} {
		for _, s := range a {
			uid := str(s, "publicUserID")
			if n, ok := names[uid]; ok {
				s["userName"] = n
			} else {
				s["userName"] = uid
			}
		}
	}
	return M{"apiVersion": 1, "today": today, "timezone": "Asia/Shanghai", "generatedAt": iso(q.now), "totals": totals, "topSegments": segments, "topSaved": saved, "topSubmissions": submitted}
}
func normalizeVideo(row M) {
	if num(row["part"]) <= 0 {
		row["part"] = nil
	}
	if s, ok := row["title"].(string); ok && len([]rune(s)) > 300 {
		row["title"] = string([]rune(s)[:300])
	}
}
func top10(list []M) M {
	a := slices.Clone(list)
	b := slices.Clone(list)
	sortRows(a, "skips", "savedMs", "uuid")
	sortRows(b, "savedMs", "skips", "uuid")
	return M{"bySkips": a[:min(10, len(a))], "bySavedMs": b[:min(10, len(b))]}
}
func (q *request) contribution(p map[string]string, rolled bool) M {
	u := p["publicUserID"]
	year, _ := strconv.Atoi(p["year"])
	today := dayOf(q.now)
	start, end := p["year"]+"-01-01", fmt.Sprintf("%04d-01-01", year+1)
	excluded := 1
	if q.one(`SELECT 1 FROM "shadowBannedUsers" WHERE "userID"=$1`, u) != nil {
		excluded = 2
	}
	var cal []M
	if rolled {
		cal = q.all(query("calendar"), u, start, end)
	} else {
		cal = q.all(query("rawCalendar"), u, excluded, midnight(start), min(midnight(end), q.now+1))
	}
	out := M{"apiVersion": 1, "today": today, "year": year, "publicUserID": u, "submissions": cal}
	if p["fields"] == "calendar" {
		return out
	}
	first, detail := dayOf(q.now-89*dayMS), dayOf(q.now-6*dayMS)
	var impact, cats []M
	if rolled {
		impact = q.all(query("impact"), u, first, today)
		cats = q.all(query("categories"), u, detail, today)
	} else {
		impact = q.all(query("rawImpact"), u, first, today)
		cats = q.all(query("rawCategories"), u, detail, today, u, u)
	}
	byDate := map[string]M{}
	for _, r := range impact {
		byDate[str(r, "date")] = r
	}
	days := []M{}
	for d := midnight(first); d <= midnight(today); d += dayMS {
		date := dayOf(d)
		m := M{"date": date, "skips": nil, "savedMs": nil, "status": "unavailable"}
		if byDate[date] != nil {
			m["skips"] = num(byDate[date]["skips"])
			m["savedMs"] = num(byDate[date]["savedMs"])
			m["status"] = "complete"
			if date == today {
				m["status"] = "partial"
			}
		}
		days = append(days, m)
	}
	cap := q.C.MaxRewardTimePerSegmentInSeconds
	var life M
	if rolled {
		life, _ = q.one(`SELECT metrics FROM private.contributor_lifetime WHERE user_id=$1`, u)["metrics"].(M)
	}
	if life == nil {
		life = q.one(query("lifetime"), cap, cap, u, excluded)
	}
	life["savedMs"] = math.Round(num(life["savedMs"]))
	top := q.all(query("topSegments"), u, detail, today, u)
	recent := q.all(query("recent"), u, q.now)
	historical := q.all(query("historical"), cap, cap, u, q.now)
	ids := []string{}
	lists := [][]M{top, recent, historical}
	for _, a := range lists {
		for _, v := range a {
			ids = append(ids, str(v, "videoID"))
		}
	}
	meta := map[string]M{}
	if len(ids) > 0 {
		for _, v := range q.all(`SELECT "videoID",cid,title,part FROM "videoInfo" WHERE "videoID"=ANY($1::text[])`, pq.Array(ids)) {
			meta[str(v, "videoID")+":"+str(v, "cid")] = v
		}
	}
	for _, a := range lists {
		for _, v := range a {
			data := meta[str(v, "videoID")+":"+str(v, "cid")]
			v["title"] = data["title"]
			v["part"] = data["part"]
			normalizeVideo(v)
		}
	}
	for _, v := range historical {
		v["savedMs"] = math.Round(num(v["savedMs"]))
	}
	for _, v := range recent {
		v["skips"] = nil
		if v["actionType"] == "skip" {
			v["skips"] = max(0, num(v["views"]))
		}
		v["status"] = "visible"
		if num(v["hidden"]) != 0 || num(v["votes"]) <= -2 {
			v["status"] = "hidden"
		}
		v["positive"] = num(v["votes"]) > 0
		delete(v, "views")
		delete(v, "votes")
		delete(v, "hidden")
	}
	out["todaySubmissions"] = q.one(query("today"), u, excluded, midnight(today), q.now)["count"]
	out["lifetime"] = life
	out["recentSubmissions"] = recent
	out["historicalTopSegments"] = top10(historical)
	out["userName"] = q.nameFor(u)
	out["timezone"] = "Asia/Shanghai"
	out["generatedAt"] = iso(q.now)
	out["detailStart"] = detail
	out["topSegments"] = top10(top)
	out["submissionBasis"] = "existing_segments"
	out["impact"] = days
	out["categories"] = cats
	return out
}
