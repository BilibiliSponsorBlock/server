package server

import (
	"context"
	"encoding/json"
	"math"
	"strconv"
	"strings"
	"time"
)

func (s *Server) refreshVideoDetailsAsync(video string) {
	if s.C.Mode == "test" {
		return
	}
	if _, loaded := s.refreshing.LoadOrStore(video, struct{}{}); loaded {
		return
	}
	s.run(func() {
		defer s.refreshing.Delete(video)
		ctx, cancel := context.WithTimeout(s.ctx, 10*time.Second)
		defer cancel()
		q := &request{Server: s, ctx: ctx, d: s.db, now: time.Now().UnixMilli()}
		_, _ = q.details(video, true)
	})
}

func inc(t int) int {
	switch t {
	case 1:
		return 1
	case 0:
		return -1
	}
	return min(0, t)
}
func (q *request) vote() result {
	id, raw, cat := q.v("UUID"), q.v("userID"), q.v("category")
	if !q.fields("UUID userID type category") || raw == "" || id == "" || q.has("type") == q.has("category") {
		return status(400)
	}
	t, e := strconv.Atoi(q.v("type"))
	if q.has("type") && (e != nil || strings.HasPrefix(q.v("type"), "+")) || !q.has("type") && cat == "" {
		return status(400)
	}
	if len(raw) < q.C.MinUserIDLength {
		return status(200)
	}
	u, anon, ip := q.user(), q.identity(q.ctx, raw+id), q.identity(q.ctx, q.ip+q.C.GlobalSalt)
	if t == 10 || t == 11 {
		return status(400)
	}
	s := q.one(`SELECT "videoID" FROM public."sponsorTimes" WHERE "UUID"=$1`, id)
	if s == nil {
		return status(404)
	}
	video := str(s, "videoID")
	vip, temp := q.vip(u), q.tempForVideo(u, video)
	if warn := q.tip(u); warn != "" {
		return result{403, "Vote rejected due to a tip from a moderator. " + warn}
	}
	if q.banned(u, ip) {
		return status(200)
	}
	var meta videoDetail
	if vip && t == 1 || t == 0 && cat == "" {
		key := "go:detail:" + video
		data, _ := q.cache.get(key)
		if data == nil && q.redis != nil {
			data, _ = q.cacheRead(q.ctx, key)
		}
		if len(data) > 0 {
			_ = json.Unmarshal(data, &meta)
		}
		q.refreshVideoDetailsAsync(video)
	}
	return q.transaction(func() result {
		if !q.lock("vote:" + anon) {
			return result{429, "Vote already in progress"}
		}
		s = q.one(`SELECT * FROM public."sponsorTimes" WHERE "UUID"=$1 FOR UPDATE`, id)
		if s == nil {
			return status(404)
		}
		own := str(s, "userID") == u
		priv := vip || temp
		votes := int(num(s["votes"]))
		locked := num(s["locked"]) != 0
		category := str(s, "category")
		action := str(s, "actionType")
		q.invalidateVideo(video)
		q.after = append(q.after, func() { q.invalidate("go:rep:" + str(s, "userID")) })
		if cat != "" {
			return q.categoryVote(s, cat, u, ip, priv, vip, own)
		}
		if t != 0 && t != 1 && t != 20 {
			return status(400)
		}
		if votes <= -2 && action != "full" && !priv && !own {
			if t == 1 {
				return result{403, "Not allowed to upvote segment with too many downvotes unless you are VIP."}
			}
			if t == 0 {
				return ok(nil)
			}
		}
		previous := q.one(`SELECT type FROM private.votes WHERE "UUID"=$1 AND "userID"=$2`, id, anon)
		last := 0
		if previous != nil {
			last = inc(int(num(previous["type"])))
		}
		delta := inc(t)
		stored := t
		if (priv || own) && t == 0 {
			delta = -(votes + 2 - last)
			if delta != -1 {
				stored = delta
			}
		}
		block := !vip && (t != 1 || votes <= -2) && (locked || q.one(`SELECT 1 FROM "lockCategories" WHERE "videoID"=$1 AND category=$2 AND "actionType"=$3 AND service=$4`, video, category, action, s["service"]) != nil)
		if priv || (!(own && delta > 0 && last >= 0) && !block && q.one(`SELECT 1 FROM "sponsorTimes" WHERE "userID"=$1 AND category=$2 AND votes > -2 AND hidden=0 AND "shadowHidden"=0 LIMIT 1`, u, category) != nil && q.one(`SELECT 1 FROM private.votes WHERE "UUID"=$1 AND "hashedIP"=$2 AND "userID"!=$3 LIMIT 1`, id, ip, anon) == nil) {
			if previous != nil {
				q.exec(`UPDATE private.votes SET type=$1,"originalType"=$2 WHERE "UUID"=$3 AND "userID"=$4`, stored, t, id, anon)
			} else {
				q.exec(`INSERT INTO private.votes ("UUID","userID","hashedIP",type,"normalUserID","originalType") VALUES($1,$2,$3,$4,$5,$6)`, id, anon, ip, stored, u, t)
			}
			q.recordVote(u)
			duration := num(s["videoDuration"])
			if d := meta.duration(str(s, "cid")); d > 0 && vip && delta > 0 && math.Abs(duration-d) > 2 {
				duration = d
			}
			q.exec(`UPDATE public."sponsorTimes" SET votes=votes+$1,hidden=CASE WHEN $2 THEN 0 ELSE hidden END,locked=CASE WHEN $3 THEN $4 ELSE locked END,"videoDuration"=$5 WHERE "UUID"=$6`, delta-last, priv && delta > 0, vip, integer(delta > 0), duration, id)
		}
		if t == 0 {
			d := meta.duration(str(s, "cid"))
			if d > 0 {
				latest := q.one(`SELECT "videoDuration","timeSubmitted" FROM public."sponsorTimes" WHERE "videoID"=$1 AND cid=$2 AND hidden=0 AND "shadowHidden"=0 AND votes > -2 AND "actionType"!='full' AND "videoDuration"!=0 ORDER BY "timeSubmitted" DESC LIMIT 1`, video, s["cid"])
				if latest != nil && math.Abs(num(latest["videoDuration"])-d) > 2 {
					q.exec(`UPDATE public."sponsorTimes" SET hidden=1 WHERE "videoID"=$1 AND cid=$2 AND "timeSubmitted"<=$3 AND "actionType"!='full' AND hidden=0 AND "shadowHidden"=0 AND votes > -2`, video, s["cid"], latest["timeSubmitted"])
					q.exec(`DELETE FROM "lockCategories" WHERE "videoID"=$1`, video)
				}
			}
		}
		return ok(nil)
	})
}
func (q *request) categoryVote(s M, cat, u, ip string, priv, vip, own bool) result {
	id := s["UUID"]
	existing := q.one(`SELECT category FROM private."categoryVotes" WHERE "UUID"=$1 AND "userID"=$2 LIMIT 1`, id, u)
	if existing["category"] == cat {
		return ok(nil)
	}
	if !q.C.supports(cat, str(s, "actionType")) || s["actionType"] == "full" {
		return bad("Not allowed to change to " + cat + " when for segment of type " + str(s, "actionType"))
	}
	if !vip && (num(s["locked"]) != 0 || q.one(`SELECT 1 FROM "lockCategories" WHERE "videoID"=$1 AND category=$2 AND service=$3`, s["videoID"], cat, s["service"]) != nil) {
		return ok(nil)
	}
	amount := 1
	if priv {
		amount = 500
	}
	add := func(k string, n int) {
		if q.exec(`UPDATE public."categoryVotes" SET votes=votes+$1 WHERE "UUID"=$2 AND category=$3`, n, id, k) == 0 {
			q.exec(`INSERT INTO public."categoryVotes" ("UUID",category,votes) VALUES($1,$2,$3)`, id, k, n)
		}
	}
	add(cat, amount)
	if existing != nil {
		add(str(existing, "category"), -amount)
		q.exec(`UPDATE private."categoryVotes" SET category=$1,"timeSubmitted"=$2,"hashedIP"=$3 WHERE "userID"=$4 AND "UUID"=$5`, cat, q.now, ip, u, id)
	} else {
		q.exec(`INSERT INTO private."categoryVotes" ("UUID","userID","hashedIP",category,"timeSubmitted") VALUES($1,$2,$3,$4,$5)`, id, u, ip, cat, q.now)
	}
	q.recordVote(u)
	cur := q.one(`SELECT votes FROM public."categoryVotes" WHERE "UUID"=$1 AND category=$2`, id, s["category"])
	base := num(cur["votes"])
	if cur == nil {
		base = 1
		if q.vip(str(s, "userID")) {
			base = 10000
		}
		add(str(s, "category"), int(base))
		q.exec(`INSERT INTO private."categoryVotes" ("UUID","userID","hashedIP",category,"timeSubmitted") VALUES($1,$2,'unknown',$3,$4)`, id, s["userID"], s["category"], s["timeSubmitted"])
	}
	next := num(q.one(`SELECT votes FROM public."categoryVotes" WHERE "UUID"=$1 AND category=$2`, id, cat)["votes"])
	if priv || own || next-base >= max(2, math.Ceil(num(s["votes"])/2)) {
		q.exec(`UPDATE public."sponsorTimes" SET category=$1 WHERE "UUID"=$2`, cat, id)
	}
	return ok(nil)
}
