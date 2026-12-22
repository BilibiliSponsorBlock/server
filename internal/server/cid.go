package server

import (
	"context"
	"encoding/json"
	"github.com/redis/go-redis/v9"
	"log/slog"
	"math"
	"strings"
	"time"
)

func (s *Server) refreshCID() {
	err := guard(func() error {
		ctx := s.ctx
		q := request{Server: s, d: s.db, ctx: ctx}
		for _, pair := range [][2]string{{`"portVideo"`, `"bvID"`}, {`"sponsorTimes"`, `"videoID"`}} {
			table, col := pair[0], pair[1]
			duration := `"videoDuration"`
			if table == `"portVideo"` {
				duration = `"biliDuration"`
			}
			cursor := ""
			for ctx.Err() == nil {
				a := q.all(`SELECT "UUID",`+col+` AS id,`+duration+` AS duration FROM `+table+` WHERE (cid IS NULL OR cid='') AND "UUID">$1 ORDER BY "UUID" LIMIT 100`, cursor)
				if len(a) == 0 {
					break
				}
				for _, r := range a {
					cursor = str(r, "UUID")
					id := str(r, "id")
					info, e := q.details(id, false)
					if e != nil {
						continue
					}
					q.saveVideo(info)
					var matches []videoPage
					for _, p := range info.Pages {
						if math.Abs(num(r["duration"])-p.Duration) < 2 {
							matches = append(matches, p)
						}
					}
					if len(matches) == 1 {
						q.exec(`UPDATE `+table+` SET cid=$1 WHERE "UUID"=$2 AND (cid IS NULL OR cid='')`, matches[0].CID, cursor)
					} else if len(info.Pages) == 1 {
						if table == `"portVideo"` {
							q.exec(`UPDATE "portVideo" SET hidden=2 WHERE "UUID"=$1`, cursor)
						} else {
							q.exec(`UPDATE "sponsorTimes" SET cid=$1,hidden=CASE WHEN "actionType"!='full' AND "videoDuration">0 THEN 1 ELSE hidden END WHERE "UUID"=$2`, info.Pages[0].CID, cursor)
						}
					}
					q.invalidateVideo(id)
					select {
					case <-time.After(100 * time.Millisecond):
					case <-ctx.Done():
						return ctx.Err()
					}
				}
			}
		}
		return nil
	})
	if err != nil {
		slog.Warn("cid refresh failed", "error", err)
	}
}

var releaseWorkerScript = redis.NewScript(`if redis.call('get',KEYS[1])==ARGV[1] then return redis.call('del',KEYS[1]) end return 0`)

const candidatesSQL = `SELECT "UUID",cid,"startTime","endTime",category,"actionType","videoDuration","timeSubmitted",CASE WHEN coalesce("portUUID",'')<>'' OR coalesce("ytbID",'')<>'' OR "userID"='PORT' THEN 1 ELSE 0 END AS ported FROM "sponsorTimes" WHERE "videoID"=$1 AND cid IN ($2,$3) AND service='YouTube' AND hidden=0 AND "shadowHidden"=0 AND votes > -2 ORDER BY "UUID" LIMIT 1001`

func (q *request) cid() result {
	q.cacheFor(0)
	read := q.r.Method == "GET" || q.r.Method == "HEAD"
	if !read && q.r.Method != "POST" {
		return status(405)
	}
	token, bearer := strings.CutPrefix(q.r.Header.Get("Authorization"), "Bearer ")
	if !bearer && q.r.Method == "POST" && q.r.Header.Get("Authorization") == "" {
		token = str(q.body, "userID")
	}
	if token == "" || len(token) > 256 || strings.TrimSpace(token) != token || q.has("userID") && q.v("userID") != token || !q.vip(q.identity(q.ctx, token)) {
		return problem(403, "vip_required")
	}
	id, old, next := q.v("videoID"), q.v("oldCid"), q.v("newCid")
	if !bvRE.MatchString(id) || !cidRE.MatchString(old) || !cidRE.MatchString(next) || num(old) > 9007199254740991 || num(next) > 9007199254740991 || old == next || q.r.Method == "POST" && (len(q.query) != 0 || !q.fields("userID videoID oldCid newCid")) || read && !q.fields("videoID oldCid newCid") {
		return problem(400, "invalid_cid_report")
	}
	key := "go:cid:" + id + ":" + old + ":" + next
	prev := q.one(`SELECT * FROM "cidMigrationLog" WHERE "videoID"=$1 AND "oldCid"=$2 AND "newCid"=$3 ORDER BY "migratedAt" DESC,id DESC LIMIT 1`, id, old, next)
	base := M{"videoID": id, "oldCid": old, "newCid": next, "algorithm": "bili-cid-migration-v5-semantic-skip", "checkedAt": q.now, "retryAfter": 0, "duration": 0, "evidence": nil}
	prior := func() result {
		var ev M
		var seg []M
		must(json.Unmarshal([]byte(str(prev, "evidence")), &ev))
		must(json.Unmarshal([]byte(str(prev, "segments")), &seg))
		base["status"] = "migrated"
		base["reason"] = "segments_migrated"
		if a, _ := ev["segmentChecks"].([]any); len(a) > len(seg) {
			base["reason"] = "segments_partially_migrated"
		}
		base["duration"] = prev["duration"]
		base["algorithm"] = prev["algorithm"]
		base["checkedAt"] = prev["migratedAt"]
		base["migrationId"] = prev["id"]
		ev["downloadedBytes"] = q.downloaded
		base["evidence"] = ev
		base["migratedSegments"] = seg
		return ok(base)
	}
	if read {
		if prev != nil {
			return prior()
		}
		if q.redis != nil {
			if b, e := q.redis.Get(q.ctx, key).Bytes(); e == nil {
				return ok(b)
			}
		}
		return problem(404, "cid_report_not_found")
	}
	if q.C.Mode == "mirror" || !q.C.CIDReplacement.Enabled || q.redis == nil {
		return problem(503, "cid_replacement_disabled")
	}
	if !q.allow(Limit{Max: 20, WindowMs: 3600000}) {
		return status(429)
	}
	snapshot := q.all(candidatesSQL, id, old, next)
	source := []M{}
	for _, s := range snapshot {
		if s["cid"] == old && num(s["ported"]) == 0 {
			source = append(source, s)
		}
	}
	if prev != nil && len(source) == 0 {
		return prior()
	}
	history := q.all(`SELECT cid,part,"channelID",title,published FROM "videoInfo" WHERE "videoID"=$1`, id)
	known := false
	for _, r := range history {
		if num(r["part"]) != 1 {
			return problem(422, "historical_multipart_video")
		}
		known = known || r["cid"] == old
	}
	if !known {
		return problem(422, "unknown_old_cid")
	}
	if len(source) == 0 {
		return problem(422, "no_source_segments")
	}
	if len(snapshot) > 500 {
		return problem(422, "too_many_segments")
	}
	digest := sha(string(encode(snapshot)))
	base["candidateSnapshotHash"] = digest
	if b, e := q.redis.Get(q.ctx, key).Bytes(); e == nil {
		var oldResult M
		if json.Unmarshal(b, &oldResult) == nil && oldResult["candidateSnapshotHash"] == digest {
			return ok(b)
		}
	}
	lease := uuid()
	acquired, e := q.redis.SetNX(q.ctx, "cidMigration.worker.v1", lease, 95*time.Second).Result()
	if e != nil {
		return problem(503, "redis_unavailable")
	}
	if !acquired {
		return problem(429, "verification_busy")
	}
	defer releaseWorkerScript.Run(context.WithoutCancel(q.ctx), q.redis, []string{"cidMigration.worker.v1"}, lease)
	finish := func(status, reason string) result {
		ttl := 10 * time.Minute
		if status == "rejected" {
			ttl = 24 * time.Hour
		}
		base["status"] = status
		base["reason"] = reason
		base["retryAfter"] = time.Now().Add(ttl).UnixMilli()
		q.redis.Set(q.ctx, key, encode(base), ttl)
		return ok(base)
	}
	info, e := q.cidPages(id)
	if e != nil {
		return finish("inconclusive", "preview_unavailable")
	}
	if len(info.Pages) != 1 || info.Pages[0].Page != 1 {
		return finish("rejected", "multipart_video")
	}
	duration := info.duration(next)
	if duration == 0 {
		return finish("rejected", "new_cid_not_current")
	}
	base["duration"] = duration
	if duration < 60 || duration > 7200 {
		return finish("inconclusive", "unsupported_duration")
	}
	for _, s := range snapshot {
		if str(s, "cid") == old && num(s["ported"]) == 0 && math.Abs(num(s["videoDuration"])-duration) >= 1 {
			return finish("rejected", "duration_mismatch")
		}
		if num(s["startTime"]) < 0 || num(s["endTime"]) < num(s["startTime"]) || num(s["endTime"]) > duration+1 {
			return finish("rejected", "segment_out_of_bounds")
		}
	}
	load := func(cid string) (preview, error) {
		var v preview
		if q.readPreview("preview:"+id+":"+cid, &v) && math.Abs(v.Duration-duration) < 1 {
			return v, nil
		}
		return q.fingerprint(id, cid, duration)
	}
	a, e := load(old)
	if e != nil {
		return finish("inconclusive", "preview_unavailable")
	}
	b, e := load(next)
	if e != nil {
		return finish("inconclusive", "preview_unavailable")
	}
	accepted, ev := verifyPreview(a, b, source)
	ev["downloadedBytes"] = q.downloaded
	base["evidence"] = ev
	if len(accepted) == 0 {
		if checks, ok := ev["segmentChecks"].([]M); ok && len(checks) > 0 {
			for _, check := range checks {
				if check["status"] == "inconclusive" {
					return finish("inconclusive", str(check, "reason"))
				}
			}
			return finish("rejected", str(checks[0], "reason"))
		}
		return finish(str(ev, "globalStatus"), str(ev, "globalReason"))
	}
	origins := map[string]string{}
	for _, r := range q.all(`SELECT segments FROM "cidMigrationLog" WHERE "videoID"=$1 AND "newCid"=$2 ORDER BY "migratedAt" DESC`, id, old) {
		var a []M
		must(json.Unmarshal([]byte(str(r, "segments")), &a))
		for _, v := range a {
			uid := str(v, "UUID")
			if origins[uid] == "" {
				origins[uid] = str(v, "originCid")
			}
		}
	}
	checks := map[string]map[string]bool{}
	selected := []M{}
	for _, s := range source {
		uid := str(s, "UUID")
		if !accepted[uid] {
			continue
		}
		origin := origins[uid]
		if origin == "" {
			origin = old
		}
		if origin != old {
			if checks[origin] == nil {
				if len(checks) >= 5 {
					return finish("inconclusive", "too_many_origins")
				}
				o, e := load(origin)
				if e != nil {
					return finish("inconclusive", "preview_unavailable")
				}
				checks[origin], _ = verifyPreview(o, b, source)
			}
			if !checks[origin][uid] {
				continue
			}
		}
		m := pick(s, "UUID startTime endTime category actionType videoDuration timeSubmitted")
		m["originCid"] = origin
		selected = append(selected, m)
	}
	if len(selected) == 0 {
		return finish("inconclusive", "origin_unverified")
	}
	fresh, e := q.cidPages(id)
	if e != nil || len(fresh.Pages) != 1 || fresh.duration(next) != duration {
		return finish("inconclusive", "video_changed_during_verification")
	}
	return q.transaction(func() result {
		if !q.lock("cid:"+id) || sha(string(encode(q.all(candidatesSQL+" FOR UPDATE", id, old, next)))) != digest {
			return problem(409, "segments_changed_during_verification")
		}
		if q.redis.Get(q.ctx, "cidMigration.worker.v1").Val() != lease {
			return problem(503, "verification_expired")
		}
		for _, h := range history {
			if h["cid"] == old {
				fresh.AuthorID = str(h, "channelID")
				fresh.Title = str(h, "title")
				fresh.Published = int64(num(h["published"]))
			}
		}
		q.saveVideo(fresh)
		for _, s := range selected {
			q.exec(`UPDATE "sponsorTimes" SET cid=$1 WHERE "UUID"=$2 AND cid=$3`, next, s["UUID"], old)
		}
		for _, s := range selected {
			q.exec(`INSERT INTO private."sponsorTimes"("videoID",cid,"hashedIP","timeSubmitted",service) SELECT DISTINCT p."videoID",$1,p."hashedIP",p."timeSubmitted",p.service FROM private."sponsorTimes" p WHERE p."videoID"=$2 AND p.cid=$3 AND p."timeSubmitted"=$4 AND p.service='YouTube' AND NOT EXISTS(SELECT 1 FROM private."sponsorTimes" n WHERE n."videoID"=$2 AND n.cid=$1 AND n."timeSubmitted"=$4 AND n."hashedIP"=p."hashedIP" AND n.service=p.service)`, next, id, old, s["timeSubmitted"])
			q.exec(`DELETE FROM private."sponsorTimes" WHERE "videoID"=$1 AND cid=$2 AND "timeSubmitted"=$3 AND service='YouTube' AND NOT EXISTS(SELECT 1 FROM public."sponsorTimes" WHERE "videoID"=$1 AND cid=$2 AND "timeSubmitted"=$3 AND service='YouTube')`, id, old, s["timeSubmitted"])
		}
		base["status"] = "migrated"
		base["reason"] = "segments_migrated"
		if len(selected) != len(source) {
			base["reason"] = "segments_partially_migrated"
		}
		base["migrationId"] = uuid()
		base["migratedSegments"] = selected
		q.exec(`INSERT INTO "cidMigrationLog" (id,"videoID","oldCid","newCid","migratedAt",duration,algorithm,evidence,segments) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`, base["migrationId"], id, old, next, q.now, duration, base["algorithm"], string(encode(ev)), string(encode(selected)))
		q.invalidateVideo(id)
		return ok(base)
	})
}
