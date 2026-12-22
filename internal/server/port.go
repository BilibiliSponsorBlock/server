package server

import (
	"math"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"time"
)

var youtubeID = regexp.MustCompile(`^[A-Za-z0-9_-]{11}$`)
var youtubeDurationRE = regexp.MustCompile(`^PT(?:(\d+)H)?(?:(\d+)M)?(?:([0-9.]+)S)?$`)

func (q *request) youtubeDuration(id string) float64 {
	if q.C.YoutubeDataAPIKey == "" {
		return 0
	}
	params := url.Values{"id": {id}, "part": {"contentDetails"}, "key": {q.C.YoutubeDataAPIKey}}
	var info struct {
		Items []struct{ ContentDetails struct{ Duration string } }
	}
	if q.fetch(q.ctx, "https://www.googleapis.com/youtube/v3/videos?"+params.Encode(), 512<<10, &info) != nil || len(info.Items) == 0 {
		return 0
	}
	parts := youtubeDurationRE.FindStringSubmatch(info.Items[0].ContentDetails.Duration)
	if parts == nil {
		return 0
	}
	return num(parts[1])*3600 + num(parts[2])*60 + num(parts[3])
}
func (q *request) upstreamSegments(id string, required []string) ([]M, error) {
	cats, acts := []string{}, []string{}
	for k, c := range q.C.Categories {
		if c.Enabled && c.SponsorBlock {
			cats = append(cats, k)
			for _, a := range c.Actions {
				if !slices.Contains(acts, a) {
					acts = append(acts, a)
				}
			}
		}
	}
	if len(cats) == 0 {
		return []M{}, nil
	}
	params := url.Values{"videoID": {id}, "categories": {string(encode(cats))}, "actionTypes": {string(encode(acts))}, "requiredSegments": {string(encode(required))}}
	var a []M
	e := q.fetch(q.ctx, "https://sponsor.ajay.app/api/skipSegments?"+params.Encode(), 4<<20, &a)
	if e != nil {
		if e.Error() == "upstream HTTP 404" {
			return []M{}, nil
		}
		return nil, e
	}
	return slices.DeleteFunc(a, func(r M) bool {
		v, _ := r["segment"].([]any)
		return len(v) != 2 || !slices.Contains(cats, str(r, "category")) || !q.C.supports(str(r, "category"), str(r, "actionType")) || str(r, "UUID") == ""
	}), nil
}
func matchingDurations(values ...float64) bool {
	return slices.Max(values)-slices.Min(values) < 2
}

func (q *request) portDuration(ytb string, a []M) float64 {
	var length, count float64
	for _, r := range a {
		if d := num(r["videoDuration"]); d > 0 {
			length += d
			count++
		}
	}
	if count > 0 {
		length /= count
	} else {
		length = q.youtubeDuration(ytb)
	}
	return length
}

func (q *request) port() result {
	id, cid, ytb, key := q.v("bvID"), q.v("cid"), q.v("ytbID"), q.v("UUID")
	if q.name == "voteport" {
		if id == "" || key == "" || !q.has("type") || q.v("userID") == "" {
			return bad("缺少参数")
		}
		if !bvRE.MatchString(id) {
			return bad("视频BV号有误")
		}
		if len(q.v("userID")) < q.C.MinUserIDLength {
			return bad("用户ID有误")
		}
		t, e := strconv.Atoi(q.v("type"))
		if e != nil {
			return bad("不支持的类型")
		}
		return q.portVote(id, key, t)
	}
	update := q.name == "updateportedsegments"
	var port M
	var duration float64
	if update {
		id = q.v("videoID")
		if id == "" || key == "" {
			return bad("缺少参数")
		}
		port = q.one(`SELECT * FROM "portVideo" WHERE "UUID"=$1 AND hidden=0 AND votes > -2`, key)
		if port == nil {
			return status(404)
		}
		if port["bvID"] != id {
			return bad("搬运视频和BV号不匹配")
		}
		cid = str(port, "cid")
		ytb = str(port, "ytbID")
		duration = num(port["biliDuration"])
		if q.redis != nil {
			got, e := q.redis.SetNX(q.ctx, "updatePortSegment:"+id, 1, time.Hour).Result()
			must(e)
			if !got {
				return result{429, "已经有人刷新过啦，每小时只能刷新一次！"}
			}
		}
	} else {
		if q.has("cid") && !cidRE.MatchString(cid) {
			return bad("cid有误")
		}
		if q.v("userID") == "" {
			return bad("No userID provided")
		}
		if len(q.v("userID")) < q.C.MinUserIDLength || id == "" || ytb == "" || q.C.Mode != "test" && (!bvRE.MatchString(id) || !youtubeID.MatchString(ytb)) {
			return bad("Invalid binding")
		}
		duration = num(q.val("biliDuration"))
	}
	v, e := q.details(id, true)
	if e != nil {
		return bad("无法获取B站视频信息，请重试。")
	}
	if cid == "" {
		if len(v.Pages) != 1 {
			return bad("插件暂时不支持绑定分P视频！")
		}
		cid = v.Pages[0].CID
	}
	actual := v.duration(cid)
	if actual == 0 {
		return bad("cid有误！请刷新页面再试")
	}
	a, e := q.upstreamSegments(ytb, []string{})
	if e != nil {
		return result{502, "无法获取搬运片段，请稍后重试。"}
	}
	if update {
		known := map[string]bool{}
		for _, r := range a {
			known[str(r, "UUID")] = true
		}
		missing := []string{}
		for _, r := range q.all(`SELECT "ytbSegmentUUID" FROM public."sponsorTimes" WHERE "portUUID"=$1 AND "ytbSegmentUUID" IS NOT NULL`, key) {
			v := str(r, "ytbSegmentUUID")
			if !known[v] {
				missing = append(missing, v)
			}
		}
		if len(missing) > 0 {
			select {
			case <-q.ctx.Done():
				return status(503)
			case <-time.After(time.Second):
			}
			retry, err := q.upstreamSegments(ytb, missing)
			if err != nil {
				return status(502)
			}
			for _, r := range retry {
				if !known[str(r, "UUID")] {
					a = append(a, r)
					known[str(r, "UUID")] = true
				}
			}
		}
	}
	length := q.portDuration(ytb, a)
	if length == 0 {
		return result{500, "无法获取YouTube视频信息，请重试。"}
	}
	if !update && math.Abs(actual-duration) >= 2 {
		return bad("视频时长异常，请刷新页面重试")
	}
	if !update && !matchingDurations(actual, length, duration) {
		return bad("与YouTube视频时长不一致，无法绑定")
	}
	u, ip := q.user(), q.identity(q.ctx, q.ip+q.C.GlobalSalt)
	vip := q.vip(u)
	rep := 0.0
	stale := map[string]string{}
	if !update {
		// Revalidate competing sources before taking the write lock. Keep the old
		// binding if its upstream cannot establish a current duration.
		for _, prev := range q.all(`SELECT "UUID","ytbID" FROM public."portVideo" WHERE "bvID"=$1 AND cid=$2 AND hidden=0 AND votes > -2 AND "ytbID"<>$3 AND abs("biliDuration"-$4)<2`, id, cid, ytb, actual) {
			source := str(prev, "ytbID")
			segments, err := q.upstreamSegments(source, []string{})
			if err != nil {
				continue
			}
			if d := q.portDuration(source, segments); d > 0 && !matchingDurations(actual, d) {
				stale[str(prev, "UUID")] = source
			}
		}
		rep = q.reputations(map[string]bool{u: true})[u]
	}
	// Precompute 5000-round segment UUID hashes outside the PostgreSQL transaction.
	precomputedUUIDs := make(map[string]string, len(a))
	for _, r := range a {
		orig := str(r, "UUID")
		if precomputedUUIDs[orig] == "" {
			precomputedUUIDs[orig] = hash(string(encode([]any{id, cid, ytb, orig, q.now})), 5000) + "9"
		}
	}
	return q.transaction(func() result {
		if !q.lock("port:" + id) {
			return result{429, "已有正在进行的提交！"}
		}
		if update {
			// The binding may have changed while we waited for both upstreams.
			current := q.one(`SELECT * FROM public."portVideo" WHERE "UUID"=$1 AND hidden=0 AND votes > -2 FOR UPDATE`, key)
			if current == nil {
				return status(404)
			}
			if current["bvID"] != id || current["cid"] != cid || current["ytbID"] != ytb || num(current["biliDuration"]) != duration || num(current["ytbDuration"]) != num(port["ytbDuration"]) {
				return result{409, "搬运绑定已变更，请重新获取"}
			}
		}
		q.invalidateVideo(id)
		if update {
			if math.Abs(actual-duration) >= 2 {
				q.exec(`UPDATE "sponsorTimes" SET hidden=2 WHERE "videoID"=$1 AND cid=$2`, id, cid)
				return status(200)
			}
			if !matchingDurations(duration, actual, length, num(port["ytbDuration"])) {
				q.exec(`UPDATE "sponsorTimes" SET hidden=2 WHERE "portUUID"=$1`, key)
				q.exec(`UPDATE "portVideo" SET hidden=2 WHERE "UUID"=$1`, key)
				return status(200)
			}
		} else {
			for _, r := range q.all(`SELECT * FROM "portVideo" WHERE "bvID"=$1 AND cid=$2 ORDER BY "timeSubmitted" DESC FOR UPDATE`, id, cid) {
				if r["ytbID"] == ytb && matchingDurations(num(r["ytbDuration"]), num(r["biliDuration"]), actual, length, duration) {
					if num(r["hidden"]) > 0 {
						return result{409, "此YouTube视频已被标记为错误的搬运视频！"}
					}
					q.portVote(id, str(r, "UUID"), 1)
					return ok(pick(r, "bvID cid ytbID UUID votes locked"))
				}
				if num(r["votes"]) > -2 && num(r["hidden"]) == 0 {
					if matchingDurations(num(r["biliDuration"]), actual) && stale[str(r, "UUID")] != str(r, "ytbID") {
						return result{409, "已有搬运视频绑定，请先投票，或在QQ群反馈"}
					}
					q.exec(`UPDATE "portVideo" SET hidden=1 WHERE "UUID"=$1`, r["UUID"])
					q.exec(`UPDATE "sponsorTimes" SET hidden=1 WHERE "portUUID"=$1`, r["UUID"])
				}
			}
			key = sha(string(encode([]any{id, cid, ytb, u, duration, length, q.now}))) + "8"
			q.saveVideo(v)
			q.exec(`INSERT INTO "portVideo"("bvID",cid,"ytbID","UUID",votes,locked,"userID","timeSubmitted","biliDuration","ytbDuration","hashedBvID","userAgent") VALUES($1,$2,$3,$4,0,$5,$6,$7,$8,$9,$10,$11)`, id, cid, ytb, key, integer(vip), u, q.now, duration, length, sha(id), q.agent())
			q.exec(`INSERT INTO private."portVideo"("bvID",cid,"UUID","hashedIP","timeSubmitted") VALUES($1,$2,$3,$4,$5)`, id, cid, key, ip, q.now)
		}
		existing := map[string]M{}
		if update {
			for _, r := range q.all(`SELECT "UUID","ytbSegmentUUID" FROM "sponsorTimes" WHERE "portUUID"=$1`, key) {
				existing[str(r, "ytbSegmentUUID")] = r
			}
		}
		for _, r := range a {
			orig := str(r, "UUID")
			if old := existing[orig]; old != nil {
				q.exec(`UPDATE "sponsorTimes" SET votes=$1 WHERE "UUID"=$2 AND votes<>$1`, r["votes"], old["UUID"])
				delete(existing, orig)
				continue
			}
			pair := r["segment"].([]any)
			vid := precomputedUUIDs[orig]
			votes := 0
			locked := vip
			if update {
				locked = r["locked"] == true || num(r["locked"]) == 1
				votes = int(num(r["votes"]))
			}
			q.exec(`INSERT INTO "sponsorTimes" ("videoID",cid,"startTime","endTime",votes,locked,"UUID","userID","timeSubmitted",views,category,"actionType",service,"videoDuration",reputation,"shadowHidden","hashedVideoID","userAgent",description,"ytbID","ytbSegmentUUID","portUUID") VALUES($1,$2,$3,$4,$5,$6,$7,'PORT',$8,0,$9,$10,'YouTube',$11,$12,0,$13,$14,$15,$16,$17,$18)`, id, cid, pair[0], pair[1], votes, integer(locked), vid, q.now, r["category"], r["actionType"], duration, rep, sha(id), q.agent(), str(r, "description"), ytb, orig, key)
			q.exec(`INSERT INTO private."sponsorTimes" ("videoID",cid,"hashedIP","timeSubmitted",service) VALUES($1,$2,$3,$4,'YouTube')`, id, cid, ip, q.now)
		}
		for _, r := range existing {
			q.exec(`UPDATE "sponsorTimes" SET hidden=2 WHERE "UUID"=$1`, r["UUID"])
		}
		if update {
			return status(200)
		}
		return ok(M{"bvID": id, "cid": cid, "ytbID": ytb, "UUID": key, "votes": 0, "locked": vip})
	})
}
func (q *request) portVote(video, key string, t int) result {
	if t != 0 && t != 1 && t != 20 {
		return bad("不支持的类型")
	}
	u := q.user()
	ip := q.identity(q.ctx, q.ip+q.C.GlobalSalt)
	priv := q.vip(u) || q.tempForVideo(u, video)
	return q.transaction(func() result {
		p := q.one(`SELECT * FROM public."portVideo" WHERE "UUID"=$1 FOR UPDATE`, key)
		if p == nil {
			return status(404)
		}
		if p["bvID"] != video {
			return bad("视频信息不匹配！")
		}
		before := int(num(p["votes"]))
		prev := q.one(`SELECT * FROM private."portVideoVotes" WHERE "UUID"=$1 AND "userID"=$2`, key, u)
		old := 20
		if prev != nil {
			old = int(num(prev["type"]))
		}
		if old == t {
			return ok(nil)
		}
		next := before + inc(t) - inc(old)
		if t == 0 && (priv || p["userID"] == u) {
			next = -2
			t = 2
		} else if t == 20 && old == 2 {
			next = int(num(prev["originalVotes"]))
		}
		if next == before {
			return ok(nil)
		}
		if prev != nil {
			q.exec(`UPDATE private."portVideoVotes" SET type=$1,"originalVotes"=$2,"originalType"=$3,"hashedIP"=$4,"timeSubmitted"=$5 WHERE id=$6`, t, before, old, ip, q.now, prev["id"])
		} else {
			q.exec(`INSERT INTO private."portVideoVotes"("bvID","UUID",type,"originalVotes","userID","hashedIP","timeSubmitted") VALUES($1,$2,$3,$4,$5,$6,$7)`, video, key, t, before, u, ip, q.now)
		}
		q.recordVote(u)
		q.exec(`UPDATE public."portVideo" SET votes=$1 WHERE "UUID"=$2`, next, key)
		if next <= -2 {
			q.exec(`UPDATE "sponsorTimes" SET hidden=2 WHERE "portUUID"=$1`, key)
		} else if before <= -2 {
			q.exec(`UPDATE "sponsorTimes" SET hidden=0 WHERE "portUUID"=$1 AND hidden=2`, key)
		}
		q.invalidateVideo(video)
		return ok(nil)
	})
}
