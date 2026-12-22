package server

import (
	"database/sql"
	"embed"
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

//go:embed sql/*.sql
var statements embed.FS

var preloadedSQL = func() map[string]string {
	entries, err := statements.ReadDir("sql")
	if err != nil {
		panic(err)
	}
	m := make(map[string]string, len(entries))
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".sql") {
			continue
		}
		b, err := statements.ReadFile("sql/" + entry.Name())
		if err != nil {
			panic(err)
		}
		m[strings.TrimSuffix(entry.Name(), ".sql")] = string(b)
	}
	return m
}()

func query(name string) string {
	sqlText, ok := preloadedSQL[name]
	if !ok {
		panic("unknown embedded SQL: " + name)
	}
	return sqlText
}
func reputation(r M) float64 {
	total := num(r["totalSubmissions"])
	if total < 5 {
		return 0
	}
	ratio := num(r["downvotedSubmissions"]) / total
	if ratio > 0.5 {
		return -.5 - (min(.7, ratio)-.5)*2/(float64(.7)-float64(.5))
	}
	ratio = num(r["nonSelfDownvotedSubmissions"]) / total
	if ratio > .3 {
		return -.5 - (min(.4, ratio)-.3)*2/(float64(.4)-float64(.3))
	}
	votes := num(r["votedSum"])
	if votes < 5 {
		return 0
	}
	v := (min(votes, 150) - 5) / 145
	l := min(50, num(r["lockedSum"])+num(r["mostUpvotedInLockedVideoSum"])) / 50
	if num(r["oldUpvotedSubmissions"]) < 3 {
		if num(r["semiOldUpvotedSubmissions"]) > 3 {
			return 2*v + 5*l
		}
		return 0
	}
	return 7*v + 20*l
}
func (q *request) reputations(ids map[string]bool) map[string]float64 {
	out := map[string]float64{}
	missing := []string{}
	generations := make(map[string]uint64, len(ids))
	for id := range ids {
		if id == "" {
			continue
		}
		key := "go:rep:" + id
		b, gen := q.cache.get(key)
		generations[id] = gen
		if b != nil {
			out[id] = num(string(b))
		} else {
			missing = append(missing, id)
		}
	}
	if len(missing) == 0 {
		return out
	}
	if q.redis != nil {
		keys := make([]string, len(missing))
		for i, id := range missing {
			keys[i] = "go:rep:" + id
		}
		hits := q.cacheReadMany(q.ctx, keys)
		pending := missing[:0]
		for i, id := range missing {
			if value, ok := hits[keys[i]]; ok {
				if parsed, err := strconv.ParseFloat(string(value), 64); err == nil {
					out[id] = parsed
					q.cache.set(keys[i], value, time.Minute, generations[id])
					continue
				}
			}
			pending = append(pending, id)
		}
		missing = pending
		if len(missing) == 0 {
			return out
		}
	}
	args := []any{q.now - 7*dayMS, q.now - 45*dayMS, pq.Array(missing)}
	var metrics []M
	if q.name == "skipsegments" {
		// A cold cache must not let optional ranking take the entire pool.
		// Preserve the submitted scores on contention or timeout, without
		// caching the fallback as if it were a successful reputation lookup.
		pool := q.db.Stats()
		if pool.InUse >= q.C.Postgres.HighLoadThreshold || pool.InUse >= q.C.Postgres.Max-1 || q.reputationRetryAt.Load() > time.Now().UnixMilli() || !q.selectingReputation.CompareAndSwap(false, true) {
			return out
		}
		defer q.selectingReputation.Store(false)
		err := guard(func() error {
			tx, err := q.db.BeginTx(q.ctx, &sql.TxOptions{ReadOnly: true})
			if err != nil {
				return err
			}
			defer tx.Rollback()
			exec(q.ctx, tx, `SET LOCAL statement_timeout='200ms'; SET LOCAL max_parallel_workers_per_gather=0; SET LOCAL jit=off`)
			metrics = rows(q.ctx, tx, query("reputation"), args...)
			return tx.Commit()
		})
		if err != nil {
			if q.ctx.Err() == nil {
				q.reputationRetryAt.Store(time.Now().Add(30 * time.Second).UnixMilli())
			}
			return out
		}
	} else {
		metrics = q.all(query("reputation"), args...)
	}
	for _, v := range metrics {
		out[str(v, "userID")] = reputation(v)
	}
	token := ""
	if q.redis != nil {
		token = uuid()
		pipe := q.redis.Pipeline()
		for _, id := range missing {
			pipe.Set(q.ctx, fillKey("go:rep:"+id), token, 2*time.Minute)
		}
		if _, err := pipe.Exec(q.ctx); err != nil {
			token = ""
		}
	}
	var fill redis.Pipeliner
	var fallbacks []func()
	if token != "" {
		fill = q.redis.Pipeline()
	}
	for _, id := range missing {
		key := "go:rep:" + id
		value := []byte(text(out[id]))
		q.cache.set(key, value, time.Minute, generations[id])
		if fill != nil {
			fallbacks = append(fallbacks, q.cacheFill(q.ctx, fill, key, value, time.Minute, token))
		}
	}
	if fill != nil {
		_, _ = fill.Exec(q.ctx)
		for _, fallback := range fallbacks {
			if fallback != nil {
				fallback()
			}
		}
	}
	return out
}
func (q *request) nameFor(id string) string {
	v := q.one(`SELECT "userName" FROM "userNames" WHERE "userID"=$1`, id)
	if v == nil {
		return id
	}
	return str(v, "userName")
}
func (q *request) users() result {
	if q.name == "userid" {
		name := q.v("username")
		exact := q.v("exact") == "true"
		if name == "" || len([]rune(name)) > 64 || !exact && len([]rune(name)) < 3 {
			return status(400)
		}
		where := `"userName"=$1`
		if !exact {
			where = `strpos("userName",$1)>0`
		}
		a := q.all(`SELECT "userName","userID" FROM "userNames" WHERE `+where+` LIMIT 10`, name)
		if len(a) == 0 {
			return status(404)
		}
		return ok(a)
	}
	if q.name == "wrapped" {
		return q.wrapped()
	}
	u := q.user()
	if u == "" && (q.name == "userinfo" || q.name == "userstats") {
		u = q.v("publicUserID")
		if u == "" {
			return bad("Invalid userID or publicUserID parameter")
		}
	}
	if u == "" {
		return status(400)
	}
	cap := q.C.MaxRewardTimePerSegmentInSeconds
	switch q.name {
	case "getusername":
		return ok(M{"userName": q.nameFor(u)})
	case "isuservip":
		return ok(M{"hashedUserID": u, "vip": q.vip(u)})
	case "getviewsforuser":
		r := q.one(`SELECT SUM(CASE WHEN "shadowHidden"=1 THEN 0 ELSE views END) AS "viewCount" FROM "sponsorTimes" WHERE "userID"=$1`, u)
		if r["viewCount"] == nil {
			return status(404)
		}
		return ok(r)
	case "getsavedtimeforuser":
		r := q.one(`SELECT SUM(least($1,"endTime"-"startTime") / 60 * views) AS "timeSaved" FROM "sponsorTimes" WHERE "userID"=$2 AND votes > -1 AND "shadowHidden"<>1`, cap, u)
		if r["timeSaved"] == nil {
			return status(404)
		}
		return ok(r)
	}
	banned := q.one(`SELECT 1 FROM "shadowBannedUsers" WHERE "userID"=$1`, u) != nil
	excluded := 1
	if banned {
		excluded = 2
	}
	fields, valid := q.list("value", strings.Fields("userID userName minutesSaved segmentCount ignoredSegmentCount viewCount ignoredViewCount warnings warningReason reputation vip lastSegmentID"))
	if !valid {
		return bad("Invalid values JSON")
	}
	totals := "minutesSaved segmentCount ignoredSegmentCount viewCount ignoredViewCount"
	var summary M
	if q.name == "userstats" || slices.ContainsFunc(strings.Fields(totals), func(v string) bool { return slices.Contains(fields, v) }) {
		summary = q.one(`SELECT coalesce(sum(CASE WHEN "shadowHidden"=1 THEN 0 ELSE least($1,"endTime"-"startTime")/60*views END) FILTER (WHERE votes > -2 AND "shadowHidden"<>$2),0) AS "minutesSaved", count(*) FILTER (WHERE votes > -2 AND "shadowHidden"<>$2) AS "segmentCount",count(*) FILTER (WHERE votes<=-2 OR "shadowHidden"=1) AS "ignoredSegmentCount",coalesce(sum(views) FILTER (WHERE votes > -2 AND "shadowHidden"<>1),0) AS "viewCount",coalesce(sum(views) FILTER(WHERE votes<=-2 OR "shadowHidden"=1),0) AS "ignoredViewCount" FROM "sponsorTimes" WHERE "userID"=$3`, cap, excluded, u)
	}
	if q.name == "userstats" {
		m := M{"userID": u, "userName": q.nameFor(u), "overallStats": pick(summary, "minutesSaved segmentCount")}
		for _, k := range []string{"category", "actionType"} {
			if q.v("fetch"+strings.ToUpper(k[:1])+k[1:]+"Stats") != "true" {
				continue
			}
			counts := M{}
			if k == "category" {
				for cat := range q.C.Categories {
					counts[cat] = 0
				}
			} else {
				for _, a := range actions {
					counts[a] = 0
				}
			}
			for _, row := range q.all(`SELECT `+pq.QuoteIdentifier(k)+` AS key,count(*) AS n FROM "sponsorTimes" WHERE "userID"=$1 AND votes > -2 AND "shadowHidden"<>$2 GROUP BY 1`, u, excluded) {
				if _, ok := counts[str(row, "key")]; ok {
					counts[str(row, "key")] = row["n"]
				}
			}
			m[k+"Count"] = counts
		}
		return ok(m)
	}
	m := M{}
	for _, f := range fields {
		if _, exists := m[f]; exists {
			continue
		}
		switch f {
		case "userID":
			m[f] = u
		case "userName":
			m[f] = q.nameFor(u)
		case "warnings":
			m[f] = q.one(`SELECT count(*) AS n FROM warnings WHERE "userID"=$1 AND enabled=1 AND type=0`, u)["n"]
		case "warningReason", "deArrowWarningReason":
			kind := 0
			if f == "deArrowWarningReason" {
				kind = 1
			}
			m[f] = str(q.one(`SELECT reason FROM warnings WHERE "userID"=$1 AND enabled=1 AND type=$2 ORDER BY "issueTime" DESC LIMIT 1`, u, kind), "reason")
		case "reputation":
			m[f] = q.reputations(map[string]bool{u: true})[u]
		case "banned":
			m[f] = banned
		case "vip":
			m[f] = q.vip(u)
		case "lastSegmentID":
			m[f] = q.one(`SELECT "UUID" FROM "sponsorTimes" WHERE "userID"=$1 ORDER BY "timeSubmitted" DESC LIMIT 1`, u)["UUID"]
		case "permissions":
			p := M{}
			for k, d := range q.C.Categories {
				if d.Enabled {
					p[k] = true
				}
			}
			m[f] = p
		case "titleSubmissionCount", "thumbnailSubmissionCount":
			m[f] = ""
		case "minutesSaved", "segmentCount":
			m["minutesSaved"] = summary["minutesSaved"]
			m["segmentCount"] = summary["segmentCount"]
		default:
			if v, ok := summary[f]; ok {
				m[f] = v
			}
		}
	}
	if len(m) == 0 {
		return bad("No valid values specified")
	}
	return ok(m)
}
func (q *request) wrapped() result {
	q.w.Header().Set("Cache-Control", "private, no-store")
	if !q.allow(Limit{Max: 10, WindowMs: 60000}) {
		return status(429)
	}
	now := time.UnixMilli(q.now).In(shanghai).Year()
	year := now - 1
	if q.has("year") {
		year, _ = strconv.Atoi(q.v("year"))
	}
	id := q.v("userID")
	if strings.TrimSpace(id) == "" || len(id) < q.C.MinUserIDLength || len(id) > 256 || year < 2020 || year > now {
		return problem(400, "invalid_wrapped_query")
	}
	u := q.user()
	period := []any{u, midnight(fmt.Sprintf("%04d-01-01", year)), midnight(fmt.Sprintf("%04d-01-01", year+1))}
	totals := q.all(query("wrapped"), append([]any{q.C.MaxRewardTimePerSegmentInSeconds}, period...)...)
	cats := []M{}
	months := make([]int, 12)
	out := M{"apiVersion": 1, "year": year, "userName": nil, "months": months, "busiestDay": nil, "firstSubmission": nil, "fastest": nil, "topVideos": []M{}}
	if name := strings.TrimSpace(q.nameFor(u)); name != "" && name != u {
		out["userName"] = name
	}
	for _, t := range totals {
		if t["category"] == nil {
			out["submissions"] = t["segments"]
			out["skips"] = t["skips"]
			out["videos"] = t["videos"]
			out["savedMs"] = t["savedMs"]
		} else {
			cats = append(cats, pick(t, "category segments"))
		}
	}
	sortRows(cats, "segments", "", "category")
	out["categories"] = cats
	best := 0
	first := ""
	bday := ""
	for _, r := range q.all(query("wrappedDays"), period...) {
		date := str(r, "date")
		n := int(num(r["segments"]))
		idx, _ := strconv.Atoi(date[5:7])
		months[idx-1] += n
		if first == "" || date < first {
			first = date
			out["firstSubmission"] = date
		}
		if n > best || n == best && date < bday {
			best = n
			bday = date
			out["busiestDay"] = M{"date": date, "submissions": n}
		}
	}
	out["topVideos"] = q.all(query("wrappedVideos"), period...)
	if f := q.one(query("wrappedFastest"), period...); f != nil {
		f["afterPublishMs"] = math.Max(0, num(f["diff"]))
		delete(f, "diff")
		out["fastest"] = f
	}
	return ok(out)
}
func sortRows(a []M, primary, secondary, tie string) {
	slices.SortStableFunc(a, func(x, y M) int {
		for _, k := range []string{primary, secondary} {
			if k == "" {
				continue
			}
			if num(x[k]) > num(y[k]) {
				return -1
			}
			if num(x[k]) < num(y[k]) {
				return 1
			}
		}
		return strings.Compare(str(x, tie), str(y, tie))
	})
}
func stringList(v any) []string {
	var out []string
	if json.Unmarshal(encode(v), &out) != nil {
		return nil
	}
	return out
}
