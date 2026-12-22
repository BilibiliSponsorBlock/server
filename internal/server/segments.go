package server

import (
	"encoding/json"
	"fmt"
	"github.com/lib/pq"
	"math"
	"math/rand/v2"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
)

var prefixRE = regexp.MustCompile(`^[a-f0-9]+$`)
var cidRE = regexp.MustCompile(`^[1-9][0-9]*$`)
var bvRE = regexp.MustCompile(`^BV[0-9A-Za-z]{10}$`)
var uuidRE = regexp.MustCompile(`^[a-f0-9]{65}$`)
var userRE = regexp.MustCompile(`^[a-f0-9]{64}$`)
var paramRE = regexp.MustCompile(`^[a-z_-]*$`)
var actions = []string{"skip", "mute", "full", "poi"}

func plural(k string) string {
	if k == "category" {
		return "categories"
	}
	return k + "s"
}
func (q *request) list(key string, def []string) ([]string, bool) {
	if q.has(plural(key)) {
		var values []string
		if json.Unmarshal([]byte(q.v(plural(key))), &values) != nil || values == nil {
			return nil, false
		}
		return values, true
	}
	if a := q.query[key]; a != nil {
		return a, true
	}
	if v, ok := q.body[key].(string); ok {
		return []string{v}, true
	}
	return def, true
}
func (c Config) supports(cat, action string) bool {
	d := c.Categories[cat]
	return d.Enabled && slices.Contains(d.Actions, action)
}
func (q *request) filters(search bool) ([]string, []string, []string) {
	var errs []string
	cats, valid := q.list("category", nil)
	acts, validA := q.list("actionType", nil)
	for _, v := range cats {
		if !paramRE.MatchString(v) {
			valid = false
		}
	}
	for _, v := range acts {
		if !paramRE.MatchString(v) {
			validA = false
		}
	}
	for _, key := range []string{"category", "actionType"} {
		if q.has(key) && q.has(plural(key)) {
			errs = append(errs, "Conflicting "+key+" parameters.")
		}
	}
	if !valid {
		errs = append(errs, "categories parameter does not match format requirements.")
	} else if cats != nil && len(cats) == 0 && !search {
		errs = append(errs, "No valid categories provided.")
	} else {
		for _, k := range cats {
			if !q.C.Categories[k].Enabled {
				errs = append(errs, "Unknown category provided.")
				break
			}
		}
	}
	if !validA {
		errs = append(errs, "actionTypes parameter does not match format requirements.")
	} else if acts != nil && len(acts) == 0 && !search {
		errs = append(errs, "No valid actionTypes provided.")
	} else {
		for _, k := range acts {
			if !slices.Contains(actions, k) {
				errs = append(errs, "Unknown actionType provided.")
				break
			}
		}
	}
	if acts == nil {
		acts = actions
		if search {
			acts = []string{"skip"}
		}
	}
	return cats, acts, errs
}
func (q *request) etag(data []byte) result {
	tag := `"` + sha(q.r.URL.RequestURI()+"\x00"+string(data)) + `"`
	q.w.Header().Set("ETag", tag)
	q.w.Header().Set("Cache-Control", "no-cache")
	if q.r.Header.Get("If-None-Match") == tag {
		return result{304, nil}
	}
	return ok(data)
}
func (q *request) readSegments() result {
	id, p := q.v("videoID"), strings.ToLower(q.tail)
	if q.name == "segmentinfo" {
		if !q.fields("UUID UUIDs") {
			return bad("Unknown query parameter.")
		}
		ids, valid := q.list("UUID", nil)
		if !valid || len(ids) == 0 {
			return bad("UUIDs parameter does not match format requirements.")
		}
		validIDs := []string{}
		seen := map[string]bool{}
		for _, k := range ids {
			if seen[k] {
				continue
			}
			seen[k] = true
			if len(seen) > 10 {
				break
			}
			if uuidRE.MatchString(k) {
				validIDs = append(validIDs, k)
			}
		}
		a := q.all(`SELECT * FROM "sponsorTimes" WHERE "UUID"=ANY($1::text[])`, pq.Array(validIDs))
		idx := map[string]M{}
		for _, v := range a {
			idx[str(v, "UUID")] = v
		}
		out := []M{}
		for _, k := range validIDs {
			out = append(out, idx[k])
		}
		if len(out) == 0 || out[0] == nil {
			return status(400)
		}
		return ok(out)
	}
	if q.name == "portvideo" {
		return q.portRead(id, p)
	}
	if p != "" && (len(p) < 4 || len(p) > q.C.MaximumPrefix || !prefixRE.MatchString(p)) {
		return bad("Hash prefix does not match format requirements.")
	}
	if q.name == "lockcategories" || q.name == "lockreason" {
		return q.locks(id, p)
	}
	if q.name == "searchsegments" {
		return q.search(id)
	}
	if p == "" && id == "" {
		return bad("videoID not specified")
	}
	if q.name == "videolabels" {
		return q.labels(id, p)
	}
	keys := "category categories actionType actionTypes service"
	if p == "" {
		keys += " videoID cid"
	}
	if !q.fields(keys) {
		return bad("Unknown query parameter.")
	}
	if q.has("cid") && !cidRE.MatchString(q.v("cid")) {
		return bad("cid parameter does not match format requirements.")
	}
	cats, acts, errs := q.filters(false)
	if len(errs) > 0 {
		return result{400, errs}
	}
	where, arg, key := `"videoID"=$1`, id, "go:video:"+id
	if p != "" {
		where = `"hashedVideoID" LIKE $1`
		arg = p[:4] + "%"
		key = "go:prefix:" + p[:4]
	}
	data := q.cached(q.ctx, key, q.segmentTTL(p), func() []byte {
		return encode(q.segmentRows(`SELECT "videoID",cid,"startTime","endTime",votes,locked,"UUID","userID",category,"actionType","videoDuration",reputation,"shadowHidden","hashedVideoID","timeSubmitted",description FROM public."sponsorTimes" WHERE service='YouTube' AND hidden=0 AND votes > -2 AND `+where+` ORDER BY "startTime"`, arg))
	})
	if string(data) == "[]" {
		return q.etag(data)
	}
	var candidates []segmentCandidate
	must(json.Unmarshal(data, &candidates))
	type group struct{ id, cid string }
	buckets := map[group][]*segmentCandidate{}
	order := []group{}
	owners := map[string]bool{}
	var idsHidden, videos, cids, times pq.StringArray
	filtered := make([]*segmentCandidate, 0, len(candidates))
	for i := range candidates {
		s := &candidates[i]
		if !strings.HasPrefix(s.HashedVideoID, p) || !q.C.supports(s.Category, s.ActionType) {
			continue
		}
		g := group{s.VideoID, s.CID}
		if cid := q.v("cid"); cid != "" && cid != g.cid {
			continue
		}
		if s.ShadowHidden != 0 {
			// Only the primary can match the submitting IP, including for cached rows.
			if q.C.Mode == "mirror" {
				continue
			}
			idsHidden = append(idsHidden, s.UUID)
			videos = append(videos, g.id)
			cids = append(cids, g.cid)
			times = append(times, text(s.TimeSubmitted))
		}
		filtered = append(filtered, s)
	}
	visible := map[string]bool{}
	if len(idsHidden) > 0 {
		ip := q.identity(q.ctx, q.ip+q.C.GlobalSalt)
		for _, row := range rows(q.ctx, q.privateExecutor(), `SELECT candidate.uuid FROM
    unnest($1::text[], $2::text[], $3::text[], $4::numeric[]) AS candidate(uuid,video,cid,submitted)
    WHERE EXISTS (SELECT FROM private."sponsorTimes" p WHERE p."videoID"=candidate.video
      AND (p.cid=candidate.cid OR p.cid IS NULL OR p.cid='') AND p."timeSubmitted"=candidate.submitted
      AND p.service='YouTube' AND p."hashedIP"=$5)`, idsHidden, videos, cids, times, ip) {
			visible[str(row, "uuid")] = true
		}
	}
	for _, s := range filtered {
		if s.ShadowHidden != 0 && !visible[s.UUID] {
			continue
		}
		g := group{s.VideoID, s.CID}
		if buckets[g] == nil {
			order = append(order, g)
		}
		buckets[g] = append(buckets[g], s)
	}
	grouped := make([][]*segmentGroup, len(order))
	for i, g := range order {
		grouped[i] = groupSegments(buckets[g], owners)
	}
	rep := q.reputations(owners)
	out := []M{}
	byID := map[string][]M{}
	ids := []string{}
	for i, g := range order {
		for _, s := range choose(grouped[i], rep) {
			if len(cats) > 0 && !slices.Contains(cats, s.Category) || !slices.Contains(acts, s.ActionType) {
				continue
			}
			r := M{"cid": s.CID, "category": s.Category, "actionType": s.ActionType, "UUID": s.UUID, "videoDuration": s.VideoDuration, "locked": s.Locked, "votes": s.Votes, "description": s.Description, "segment": [2]float64{s.StartTime, s.EndTime}}
			if byID[g.id] == nil {
				ids = append(ids, g.id)
			}
			byID[g.id] = append(byID[g.id], r)
		}
	}
	for _, video := range ids {
		if p == "" {
			out = byID[video]
		} else {
			out = append(out, M{"videoID": video, "segments": byID[video]})
		}
	}
	if len(idsHidden) > 0 {
		q.cacheFor(0)
		return ok(out)
	}
	return q.etag(encode(out))
}

type segmentGroup struct {
	members    []*segmentCandidate
	locked     bool
	votes, rep float64
}

// Only competing segments need current author scores. The response does not
// include reputation, and unrelated CIDs and videos never compete.
func groupSegments(items []*segmentCandidate, owners map[string]bool) []*segmentGroup {
	groups := []*segmentGroup{}
	first := 0
	cursor := -1.0
	for _, s := range items {
		a, b := s.StartTime, s.EndTime
		if a >= cursor {
			first = len(groups)
		}
		cursor = max(cursor, b)
		var selected *segmentGroup
		for _, g := range groups[first:] {
			for _, other := range g.members {
				if other.Category != s.Category {
					continue
				}
				x, y := other.StartTime, other.EndTime
				threshold := 0.1
				if other.ActionType != s.ActionType {
					threshold = 0.6
				}
				if (min(b, y)-max(a, x))/(max(b, y)-min(a, x)) >= threshold {
					selected = g
					break
				}
			}
			if selected != nil {
				break
			}
		}
		if selected == nil {
			selected = &segmentGroup{}
			groups = append(groups, selected)
		}
		selected.members = append(selected.members, s)
		selected.votes += s.Votes
		selected.locked = selected.locked || s.Locked != 0
	}
	var full, poi int
	for _, g := range groups {
		for _, s := range g.members {
			if s.ActionType == "full" {
				full++
			}
			if s.ActionType == "poi" {
				poi++
			}
		}
	}
	for _, g := range groups {
		for _, s := range g.members {
			if len(g.members) > 1 || full > 1 && s.ActionType == "full" || poi > 1 && s.ActionType == "poi" {
				owners[s.UserID] = true
			}
		}
	}
	return groups
}

func choose(groups []*segmentGroup, rep map[string]float64) []*segmentCandidate {
	for _, g := range groups {
		for _, s := range g.members {
			r := s.Reputation
			if current := rep[s.UserID]; current != 0 {
				r = min(r, current)
			}
			s.Reputation = r
			g.rep += r
		}
		if g.locked {
			g.members = slices.DeleteFunc(g.members, func(s *segmentCandidate) bool { return s.Locked == 0 })
		}
		g.rep /= float64(len(g.members))
	}
	for _, kind := range []string{"full", "poi"} {
		var best *segmentGroup
		other := []*segmentGroup{}
		for _, g := range groups {
			if g.members[0].ActionType != kind {
				other = append(other, g)
				continue
			}
			if best == nil || g.locked && !best.locked || g.locked == best.locked && better(g.votes+g.rep, best.votes+best.rep) {
				best = g
			}
		}
		groups = other
		if best != nil {
			groups = append(groups, best)
		}
	}
	out := make([]*segmentCandidate, 0, len(groups))
	for _, g := range groups {
		b := g.members[0]
		for _, s := range g.members[1:] {
			if better(s.Votes+s.Reputation, b.Votes+b.Reputation) {
				b = s
			}
		}
		out = append(out, b)
	}
	return out
}

type segmentCandidate struct {
	VideoID, CID, UUID, UserID, Category, ActionType, HashedVideoID, Description string
	StartTime, EndTime, Votes, Locked, VideoDuration, Reputation, ShadowHidden   float64
	TimeSubmitted                                                                json.Number
}

func better(a, b float64) bool { return a > b || a == b && rand.IntN(2) == 0 }

// Four-character hash buckets have a bounded key space and are invalidated
// by videoKeys on each change. Keep them warm across the five-minute window.
func (q *request) segmentTTL(prefix string) time.Duration {
	if prefix != "" && q.redis != nil && q.C.Mode == "production" {
		return time.Duration(min(max(1, q.C.Redis.ExpiryTime), 3600)) * time.Second
	}
	return 5 * time.Minute
}

// Select one public full-video label per part for all three query forms.
func (q *request) labelRows(where string, arg any) []M {
	rows := q.segmentRows(`SELECT "videoID",cid,category,"UUID",locked,votes,"videoDuration" FROM public."sponsorTimes" WHERE service='YouTube' AND "actionType"='full' AND hidden=0 AND "shadowHidden"=0 AND votes > -2 AND `+where+` ORDER BY "startTime", "UUID"`, arg)
	type part struct{ id, cid string }
	index := map[part]int{}
	best := []M{}
	for _, row := range rows {
		cat := str(row, "category")
		if !q.C.supports(cat, "full") {
			continue
		}
		key := part{str(row, "videoID"), str(row, "cid")}
		i, found := index[key]
		if !found {
			index[key] = len(best)
			best = append(best, row)
			continue
		}
		old := best[i]
		if num(row["locked"]) > num(old["locked"]) || num(row["locked"]) == num(old["locked"]) && q.C.Categories[cat].FullVideoPriority < q.C.Categories[str(old, "category")].FullVideoPriority {
			best[i] = row
		}
	}
	return best
}

func (q *request) labelsByID(ids []string) map[string][]M {
	out := make(map[string][]M, len(ids))
	for _, id := range ids {
		out[id] = []M{}
	}
	for _, row := range q.labelRows(`"videoID"=ANY($1::text[])`, pq.Array(ids)) {
		id := str(row, "videoID")
		out[id] = append(out[id], pick(row, "cid category UUID locked votes videoDuration"))
	}
	return out
}

func (q *request) labels(id, p string) result {
	if p == "" {
		return q.etag(q.cached(q.ctx, q.labelKey(id), q.segmentTTL(""), func() []byte {
			return encode(q.labelsByID([]string{id})[id])
		}))
	}
	loadPrefix := func(prefix string) []byte {
		out := []M{}
		idx := map[string]int{}
		for _, row := range q.labelRows(`"hashedVideoID" LIKE $1`, prefix+"%") {
			video := str(row, "videoID")
			i, ok := idx[video]
			if !ok {
				i = len(out)
				idx[video] = i
				out = append(out, M{"videoID": video, "segments": []M{}})
			}
			out[i]["segments"] = append(out[i]["segments"].([]M), pick(row, "cid category"))
		}
		return encode(out)
	}
	if len(p) > 4 {
		prefix := p[:4]
		data := q.cached(q.ctx, "go:label:"+q.version+":prefix:"+prefix, q.segmentTTL(prefix), func() []byte {
			return loadPrefix(prefix)
		})
		var groups []M
		must(json.Unmarshal(data, &groups))
		filtered := groups[:0]
		for _, group := range groups {
			if strings.HasPrefix(sha(str(group, "videoID")), p) {
				filtered = append(filtered, group)
			}
		}
		return q.etag(encode(filtered))
	}
	return q.etag(q.cached(q.ctx, "go:label:"+q.version+":prefix:"+p, q.segmentTTL(p), func() []byte { return loadPrefix(p) }))
}
func (q *request) portRead(id, p string) result {
	if p != "" && (len(p) > 64 || !prefixRE.MatchString(p)) {
		return bad("无效参数")
	}
	if p == "" && !bvRE.MatchString(id) {
		return bad("无效BV号")
	}
	if q.has("cid") && !cidRE.MatchString(q.v("cid")) {
		return bad("cid有误")
	}
	where, arg, key := `"bvID"=$1`, id, id
	if p != "" {
		where = `"hashedBvID" LIKE $1`
		key = p[:min(3, len(p))]
		arg = key + "%"
	}
	load := func() []byte {
		return encode(q.all(`SELECT "bvID",cid,"ytbID","UUID",votes,locked,"hashedBvID" FROM "portVideo" WHERE hidden=0 AND votes > -2 AND `+where, arg))
	}
	var data []byte
	if len(p) > 0 && len(p) < 3 {
		data = load()
	} else {
		data = q.cached(q.ctx, "go:port:"+key, 300*time.Second, load)
	}
	var out []M
	must(json.Unmarshal(data, &out))
	if p != "" {
		filtered := make([]M, 0, len(out))
		for _, v := range out {
			h := str(v, "hashedBvID")
			if h == "" {
				h = sha(str(v, "bvID"))
			}
			if strings.HasPrefix(h, p) {
				delete(v, "hashedBvID")
				filtered = append(filtered, v)
			}
		}
		return ok(filtered)
	}
	for _, r := range out {
		if !q.has("cid") || q.v("cid") == str(r, "cid") {
			delete(r, "hashedBvID")
			return ok(r)
		}
	}
	return status(404)
}
func (q *request) locks(id, p string) result {
	acts, v := q.list("actionType", []string{"skip", "mute"})
	if !v || id == "" && p == "" {
		return status(400)
	}
	where, arg := `l."videoID"=$1`, id
	if p != "" {
		where = `l."hashedVideoID" LIKE $1`
		arg = p + "%"
	}
	a := q.all(`SELECT l."videoID",l."hashedVideoID" as hash,l.category,l.reason,l."userID",n."userName" FROM "lockCategories" l LEFT JOIN "userNames" n USING ("userID") WHERE `+where+` AND l.service='YouTube' AND l."actionType"=ANY($2::text[]) ORDER BY l.id`, arg, pq.Array(acts))
	out := []M{}
	if q.name == "lockreason" {
		cats, v := q.list("category", nil)
		if !v {
			return bad("Categories parameter does not match format requirements.")
		}
		for _, cat := range cats {
			if !slices.ContainsFunc(acts, func(k string) bool { return q.C.supports(cat, k) }) {
				continue
			}
			lock := M{"category": cat, "locked": 0, "reason": "", "userID": "", "userName": ""}
			for _, r := range a {
				if r["category"] == cat {
					lock = M{"category": cat, "locked": 1, "reason": str(r, "reason"), "userID": str(r, "userID"), "userName": str(r, "userName")}
					break
				}
			}
			out = append(out, lock)
		}
		return ok(out)
	}
	by := map[string]M{}
	for _, r := range a {
		k := str(r, "videoID")
		if by[k] == nil {
			by[k] = M{"videoID": k, "hash": r["hash"], "categories": []string{}, "reason": ""}
			out = append(out, by[k])
		}
		m := by[k]
		m["categories"] = append(m["categories"].([]string), str(r, "category"))
		if len(str(r, "reason")) > len(str(m, "reason")) {
			m["reason"] = r["reason"]
		}
	}
	if p != "" {
		return ok(out)
	}
	if len(out) == 0 {
		return status(404)
	}
	return ok(M{"reason": out[0]["reason"], "categories": out[0]["categories"], "actionTypes": acts})
}
func (q *request) search(id string) result {
	if !q.fields("videoID category categories actionType actionTypes service page limit sortBy sortDir minVotes maxVotes minViews maxViews locked hidden ignored") {
		return bad("Unknown parameter provided.")
	}
	if id == "" {
		return bad("videoID not specified")
	}
	cats, acts, errs := q.filters(true)
	if len(errs) > 0 {
		if strings.HasPrefix(errs[0], "Conflicting") {
			return bad("Conflicting parameters provided.")
		}
		if strings.HasPrefix(errs[0], "categories parameter") {
			return bad("Categories parameter does not match format requirements.")
		}
		return bad(errs[0])
	}
	page, _ := strconv.Atoi(q.v("page"))
	if page < 0 || page > math.MaxInt/100 {
		page = 0
	}
	limit, _ := strconv.Atoi(q.v("limit"))
	if limit < 1 || limit > 100 {
		limit = 10
	}
	sort := ""
	for _, k := range []string{"startTime", "endTime", "votes", "views"} {
		if strings.EqualFold(q.v("sortBy"), k) {
			sort = pq.QuoteIdentifier(k)
			if q.v("sortDir") == "desc" {
				sort += " DESC"
			}
			sort += ","
		}
	}
	args := []any{id, pq.Array(acts)}
	filter := `"actionType"=ANY($2::text[])`
	for _, v := range []struct {
		key, op string
		def     float64
	}{{"minVotes", "votes>=", -3}, {"minViews", "views>=", -1}, {"maxVotes", "votes<=", math.Inf(1)}, {"maxViews", "views<=", math.Inf(1)}} {
		f := v.def
		if q.has(v.key) {
			var e error
			f, e = strconv.ParseFloat(q.v(v.key), 64)
			if e != nil {
				continue
			}
		}
		if !math.IsInf(f, 0) {
			args = append(args, f)
			filter += fmt.Sprintf(" AND %s$%d", v.op, len(args))
		}
	}
	if len(cats) > 0 {
		args = append(args, pq.Array(cats))
		filter += fmt.Sprintf(" AND category=ANY($%d::text[])", len(args))
	}
	if q.v("locked") == "false" {
		filter += " AND locked=0"
	}
	if q.v("hidden") == "false" {
		filter += " AND hidden=0"
	}
	if q.v("ignored") == "false" {
		filter += ` AND votes > -2 AND hidden=0 AND "shadowHidden"=0`
	}
	m := q.one(fmt.Sprintf(`WITH src AS MATERIALIZED (SELECT cid,"UUID","timeSubmitted","startTime","endTime",category,"actionType",votes,views,locked,hidden,"shadowHidden","userID",description FROM "sponsorTimes" WHERE "videoID"=$1 AND service='YouTube'),matches AS(SELECT * FROM src WHERE %s),page AS (SELECT * FROM matches ORDER BY %s"timeSubmitted","UUID" LIMIT %d OFFSET %d) SELECT EXISTS(SELECT 1 FROM src) AS present,(SELECT count(*) FROM matches) AS "segmentCount",coalesce((SELECT json_agg(page) FROM page),'[]') AS segments`, filter, sort, limit, page*limit), args...)
	if m["present"] != true {
		return status(404)
	}
	delete(m, "present")
	m["page"] = page
	return ok(m)
}
