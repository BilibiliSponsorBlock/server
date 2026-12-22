package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/lib/pq"
	"io"
	"math"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"time"
)

var numeric = regexp.MustCompile(`^-?(?:\d+(?:\.\d+)?|\.\d+)$`)

func decimal(v any) bool {
	return numeric.MatchString(text(v)) && !math.IsInf(num(v), 0) && !math.IsNaN(num(v))
}
func integer(b bool) int {
	if b {
		return 1
	}
	return 0
}
func (q *request) agent() string {
	if q.has("userAgent") {
		return q.v("userAgent")
	}
	a := q.r.Header.Get("Origin")
	if a == "" {
		return ""
	}
	_, x, found := strings.Cut(a, "://")
	if found {
		a = x
	}
	if v := q.r.Header.Get("X-Ext-Version"); v != "" {
		a += "/" + v
	}
	return a
}
func (s *Server) fetch(ctx context.Context, addr string, maxBytes int64, out any) error {
	req, e := http.NewRequestWithContext(ctx, "GET", addr, nil)
	if e != nil {
		return e
	}
	req.Header.Set("User-Agent", "BilibiliSponsorBlock/Go")
	res, e := s.client.Do(req)
	if e != nil {
		return e
	}
	defer res.Body.Close()
	if res.StatusCode != 200 {
		return fmt.Errorf("upstream HTTP %d", res.StatusCode)
	}
	b, e := io.ReadAll(io.LimitReader(res.Body, maxBytes+1))
	if e != nil || int64(len(b)) > maxBytes {
		return errors.New("invalid upstream body")
	}
	return json.Unmarshal(b, out)
}

type videoPage struct {
	CID      string
	Page     int
	Part     string
	Duration float64
}
type videoDetail struct {
	ID, AuthorID, AuthorName, Title string
	Published                       int64
	Pages                           []videoPage
}

func (v videoDetail) duration(cid string) float64 {
	for _, p := range v.Pages {
		if p.CID == cid {
			return p.Duration
		}
	}
	return 0
}
func (q *request) details(id string, force bool) (videoDetail, error) {
	return q.videoDetails(id, force, nil)
}

func (q *request) submissionDetails(id, cid string, declared float64) (videoDetail, error) {
	return q.videoDetails(id, cid == "", func(v videoDetail) bool {
		for _, p := range v.Pages {
			if p.CID == cid {
				return declared == 0 || math.Abs(declared-p.Duration) < 2
			}
		}
		return false
	})
}

func (q *request) videoDetails(id string, force bool, acceptCached func(videoDetail) bool) (videoDetail, error) {
	var v videoDetail
	key := "go:detail:" + id
	if force {
		q.invalidate(key)
	}
	fresh := false
	data := q.cachedResult(q.ctx, key, 5*time.Minute, func() ([]byte, bool) {
		fresh = true
		for _, p := range []string{"/x/web-interface/view", "/x/player/pagelist"} {
			for _, base := range []string{q.C.BilibiliAPIURL, q.C.BilibiliFallbackAPIURL} {
				if base == "" {
					continue
				}
				if q.waitVideo(q.ctx) != nil {
					return nil, false
				}
				var r struct {
					Code int
					Data json.RawMessage
				}
				if q.fetch(q.ctx, strings.TrimRight(base, "/")+p+"?bvid="+url.QueryEscape(id), 4<<20, &r) != nil || r.Code != 0 {
					continue
				}
				var a struct {
					Owner struct {
						Mid  any
						Name string
					}
					Title   string
					Pubdate int64
					Pages   []M
				}
				if p == "/x/player/pagelist" {
					if json.Unmarshal(r.Data, &a.Pages) != nil {
						continue
					}
				} else if json.Unmarshal(r.Data, &a) != nil {
					continue
				}
				if len(a.Pages) == 0 {
					continue
				}
				v := videoDetail{ID: id, AuthorID: text(a.Owner.Mid), AuthorName: a.Owner.Name, Published: a.Pubdate, Title: a.Title}
				for _, m := range a.Pages {
					v.Pages = append(v.Pages, videoPage{fmt.Sprintf("%.0f", num(m["cid"])), int(num(m["page"])), str(m, "part"), num(m["duration"])})
				}
				return encode(v), v.AuthorID != "" && v.AuthorID != "0"
			}
		}
		return nil, false
	})
	if len(data) == 0 || json.Unmarshal(data, &v) != nil {
		return v, errors.New("video unavailable")
	}
	if !fresh && !force && (v.AuthorID == "" || acceptCached != nil && !acceptCached(v)) {
		return q.details(id, true)
	}
	return v, nil
}
func (q *request) saveVideo(v videoDetail) {
	if len(v.Pages) == 0 {
		return
	}
	cids := make([]string, len(v.Pages))
	parts := make([]int64, len(v.Pages))
	partTitles := make([]string, len(v.Pages))
	for i, p := range v.Pages {
		cids[i] = p.CID
		parts[i] = int64(p.Page)
		partTitles[i] = p.Part
	}
	q.exec(`INSERT INTO public."videoInfo" AS t("videoID",cid,"channelID",title,part,"partTitle",published) SELECT DISTINCT ON (u.cid) $1,u.cid,$2,$3,u.part,u.part_title,$4 FROM unnest($5::text[],$6::bigint[],$7::text[]) WITH ORDINALITY AS u(cid,part,part_title,ord) ORDER BY u.cid,u.ord ON CONFLICT("videoID",cid) DO UPDATE SET "channelID"=coalesce(nullif(t."channelID",''),excluded."channelID"),title=coalesce(nullif(t.title,''),excluded.title),part=coalesce(nullif(t.part,0),excluded.part),"partTitle"=coalesce(nullif(t."partTitle",''),excluded."partTitle"),published=coalesce(nullif(t.published,0),excluded.published) WHERE t."channelID"='' OR t.title='' OR t.part=0 OR t."partTitle" IS NULL OR t."partTitle"='' OR t.published=0`, v.ID, v.AuthorID, v.Title, v.Published, pq.Array(cids), pq.Array(parts), pq.Array(partTitles))
}
func (q *request) temporary(user, channel string) bool {
	if q.redis == nil || channel == "" {
		return false
	}
	current, e := q.redis.Get(q.ctx, "vip.temp."+user).Result()
	return e == nil && current == channel
}
func (q *request) tempForVideo(user, video string) bool {
	if q.redis == nil {
		return false
	}
	channel, e := q.redis.Get(q.ctx, "vip.temp."+user).Result()
	if e != nil || channel == "" {
		return false
	}
	d, e := q.details(video, false)
	return e == nil && d.AuthorID == channel
}
func (q *request) tip(u string) string {
	rows := q.all(`SELECT reason FROM warnings WHERE "userID"=$1 AND "issueTime">$2 AND enabled=1 AND type=0 ORDER BY length(reason) DESC`, u, q.now-int64(q.C.HoursAfterWarningExpires)*3600000)
	if len(rows) == 0 || len(rows) < q.C.MaxNumberOfActiveWarnings {
		return ""
	}
	return "Tip message: '" + str(rows[0], "reason") + "'"
}
func coverage(ranges [][2]float64) float64 {
	slices.SortFunc(ranges, func(x, y [2]float64) int {
		if x[0] < y[0] {
			return -1
		}
		if x[0] > y[0] {
			return 1
		}
		return 0
	})
	var end, total float64
	for _, r := range ranges {
		total += max(0, r[1]-max(r[0], end))
		end = max(end, r[1])
	}
	return total
}

type submission struct {
	a, b     float64
	cat, act string
	orig     []any
}

func (q *request) submit() result {
	const shared = "videoID cid userID service videoDuration userAgent"
	for k := range q.query {
		if !slices.Contains(strings.Fields(shared+" startTime endTime category actionType description"), k) {
			return bad("Unknown parameter.")
		}
	}
	for k, v := range q.body {
		if !slices.Contains(strings.Fields(shared+" segments"), k) {
			return bad("Unknown parameter.")
		}
		if q.query[k] != nil && k != "service" && q.v(k) != text(v) {
			return bad("Conflicting " + k + " values in query and body.")
		}
	}
	id, cid, raw := q.v("videoID"), q.v("cid"), q.v("userID")
	list, posted := q.body["segments"].([]any)
	if !posted && !q.has("segments") {
		list = []any{M{"segment": []any{q.val("startTime"), q.val("endTime")}, "category": q.v("category"), "actionType": q.v("actionType"), "description": q.v("description")}}
	}
	if len(list) == 0 {
		return bad("No valid segments.")
	}
	items := []submission{}
	seen := map[string]bool{}
	for _, rawItem := range list {
		v, _ := rawItem.(M)
		pair, _ := v["segment"].([]any)
		cat, ok := v["category"].(string)
		if !ok || len(pair) != 2 || !decimal(pair[0]) || !decimal(pair[1]) {
			if posted {
				return bad("No valid segments.")
			}
			return bad("No valid segment time.")
		}
		act := str(v, "actionType")
		if act == "" {
			act = "skip"
		}
		if str(v, "description") != "" {
			return bad("No valid segment description.")
		}
		s := submission{num(pair[0]), num(pair[1]), cat, act, pair}
		key := string(encode([]any{s.a, s.b, cat, act}))
		if seen[key] {
			return bad("No valid duplicate segments.")
		}
		seen[key] = true
		items = append(items, s)
	}
	declared := num(q.val("videoDuration"))
	if q.has("videoDuration") && (!decimal(q.val("videoDuration")) || declared < 0) {
		return bad("No valid videoDuration.")
	}
	if q.has("cid") && !cidRE.MatchString(cid) {
		return bad("No valid cid. cid有误")
	}
	if raw == "" {
		return bad("No userID provided")
	}
	if len(raw) < q.C.MinUserIDLength {
		return bad(fmt.Sprintf("No valid userID. 私人用户ID至少 %d 个字符长", q.C.MinUserIDLength))
	}
	if id == "" {
		return bad("No valid videoID.")
	}
	if q.C.Mode != "test" && !bvRE.MatchString(id) {
		return bad("No valid videoID. 无法提取BVID")
	}
	info, e := q.submissionDetails(id, cid, declared)
	if e != nil {
		return bad("视频不存在")
	}
	if cid == "" {
		if len(info.Pages) > 1 {
			return bad("暂不支持分P视频提交")
		}
		cid = info.Pages[0].CID
	}
	duration := info.duration(cid)
	if !slices.ContainsFunc(info.Pages, func(p videoPage) bool { return p.CID == cid }) {
		return bad("cid有误！请刷新页面再试")
	}
	if declared > 0 && (duration == 0 || math.Abs(duration-declared) < 2) {
		duration = declared
	}
	// Verified metadata corrections survive a rejected submission on the direct path.
	if correction := q.transaction(func() result {
		if !q.lock("submit:" + id + ":" + cid) {
			return status(429)
		}
		old := q.all(`SELECT "videoDuration" FROM "sponsorTimes" WHERE "videoID"=$1 AND cid=$2 AND service='YouTube' AND hidden=0 AND "shadowHidden"=0 AND "actionType"!='full' AND votes > -2 AND "videoDuration"!=0`, id, cid)
		if info.duration(cid) > 0 && len(old) > 0 && !slices.ContainsFunc(old, func(m M) bool { return math.Abs(num(m["videoDuration"])-info.duration(cid)) < 2 }) {
			q.exec(`UPDATE "sponsorTimes" SET hidden=1 WHERE "videoID"=$1 AND cid=$2 AND hidden=0 AND "shadowHidden"=0 AND "actionType"!='full' AND votes > -2 AND "videoDuration"!=0 AND "videoDuration"<>$3`, id, cid, info.duration(cid))
			q.invalidateVideo(id)
			q.exec(`DELETE FROM "lockCategories" WHERE "videoID"=$1 AND service='YouTube'`, id)
		}
		return status(200)
	}); correction.code != 200 {
		return correction
	}
	u := q.user()
	vip := q.vip(u)
	temp := q.temporary(u, info.AuthorID)
	if warn := q.tip(u); warn != "" {
		return result{403, "Submission rejected due to a tip from a moderator. Your userID is " + u + ". " + warn}
	}
	ip := q.identity(q.ctx, q.ip+q.C.GlobalSalt)
	banned := q.banned(u, ip)
	rep := q.reputations(map[string]bool{u: true})[u]
	return q.transaction(func() result {
		if !q.lock("submit:" + id + ":" + cid) {
			return result{429, "已有进行中的提交！"}
		}
		ranges := [][2]float64{}
		todo := []submission{}
		onlyDuplicates := true
		for _, s := range items {
			d := q.C.Categories[s.cat]
			if !d.Enabled {
				return bad("Category doesn't exist.")
			}
			if !q.C.supports(s.cat, s.act) {
				return bad("ActionType is not supported with this category.")
			}
			if !vip {
				l := q.one(`SELECT reason FROM "lockCategories" WHERE "videoID"=$1 AND category=$2 AND "actionType"=$3 AND service='YouTube'`, id, s.cat, s.act)
				if l != nil {
					return result{403, "Users have voted that all the segments required for this video have already been submitted for the following category: '" + s.cat + "'\nReason: " + str(l, "reason")}
				}
			}
			if s.a < 0 || s.b < s.a || duration > 0 && s.b > duration || (s.act == "full" && (s.a != 0 || s.b != 0)) || (s.act == "poi" && s.a != s.b) || (s.act != "poi" && s.act != "full" && s.a == s.b) {
				return bad("One of your segments times are invalid (too short, endTime before startTime, etc.)")
			}
			if !vip && !temp {
				if s.act == "poi" && s.a < q.C.PoiMinimumStartTime {
					return bad("POI cannot be that early")
				}
				if s.act == "skip" && s.b-s.a < d.MinimumSkipDuration {
					return bad(fmt.Sprintf("Segments must be longer than %g second long", d.MinimumSkipDuration))
				}
			}
			if !d.ExcludeFromCoverage {
				ranges = append(ranges, [2]float64{s.a, s.b})
			}
			dupe := q.one(`SELECT "UUID" FROM "sponsorTimes" WHERE "videoID"=$1 AND cid=$2 AND category=$3 AND "actionType"=$4 AND "startTime"=$5 AND "endTime"=$6 AND description='' AND service='YouTube' LIMIT 1`, id, cid, s.cat, s.act, s.a, s.b)
			if dupe != nil {
				if s.act == "full" {
					onlyDuplicates = false
					sub := *q
					sub.query = nil
					sub.body = M{"UUID": dupe["UUID"], "type": 1, "userID": raw}
					sub.after = nil
					sub.vote()
					q.after = append(q.after, sub.after...)
				}
				continue
			}
			onlyDuplicates = false
			todo = append(todo, s)
		}
		if onlyDuplicates {
			return result{409, "该片段已经被提交！"}
		}
		if !vip && !temp {
			for _, r := range q.all(`SELECT "startTime","endTime" FROM "sponsorTimes" WHERE "userID"=$1 AND "videoID"=$2 AND cid=$3 AND service='YouTube' AND votes > -1 AND category!='padding' AND hidden=0`, u, id, cid) {
				ranges = append(ranges, [2]float64{num(r["startTime"]), num(r["endTime"])})
			}
			coverageDuration := info.duration(cid)
			if coverageDuration <= 0 {
				coverageDuration = duration
			}
			if coverageDuration > 0 && coverage(ranges) > coverageDuration*.8 {
				return result{403, "Submissions rejected: 您提交的片段总长度超过了视频的80%。 If this is an issue, contact a moderator."}
			}
		}
		q.saveVideo(info)
		out := []M{}
		for _, s := range todo {
			if banned && s.act == "full" {
				continue
			}
			key := sha(string(encode([]any{id, cid, s.a, s.b, u, "", s.cat, s.act, "YouTube"}))) + "7"
			q.exec(`INSERT INTO public."sponsorTimes" ("videoID",cid,"startTime","endTime",votes,locked,"UUID","userID","timeSubmitted",views,category,"actionType",service,"videoDuration",reputation,"shadowHidden","hashedVideoID","userAgent",description) VALUES($1,$2,$3,$4,0,0,$5,$6,$7,0,$8,$9,'YouTube',$10,$11,$12,$13,$14,'')`, id, cid, s.a, s.b, key, u, q.now, s.cat, s.act, duration, rep, integer(banned), sha(id), q.agent())
			q.exec(`INSERT INTO private."sponsorTimes" ("videoID",cid,"hashedIP","timeSubmitted",service) VALUES($1,$2,$3,$4,'YouTube')`, id, cid, ip, q.now)
			out = append(out, M{"UUID": key, "category": s.cat, "segment": s.orig})
		}
		q.invalidateVideo(id)
		q.after = append(q.after, func() { q.invalidate("go:rep:" + u) })
		return ok(out)
	})
}
