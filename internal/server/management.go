package server

import (
	"github.com/lib/pq"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode"
)

func msg(code int, s string) result { return result{code, M{"message": s}} }
func (q *request) manage() result {
	raw := q.v("userID")
	id := q.v("videoID")
	admin := q.identity(q.ctx, q.v("adminUserID"))
	isAdmin := admin != "" && admin == q.C.AdminUserID
	enabled := q.v("enabled") == "true"
	if q.name == "warnuser" {
		return q.warning()
	}
	if raw == "" {
		return status(400)
	}
	switch q.name {
	case "adduserasvip":
		if admin == "" {
			return status(400)
		}
		if !isAdmin {
			return status(403)
		}
		if enabled {
			q.exec(`INSERT INTO "vipUsers" VALUES($1) ON CONFLICT DO NOTHING`, raw)
		} else {
			q.exec(`DELETE FROM "vipUsers" WHERE "userID"=$1`, raw)
		}
		q.invalidate("go:vip:" + raw)
		return status(200)
	case "feature":
		if admin == "" {
			return status(400)
		}
		if !isAdmin && !q.vip(admin) {
			return status(403)
		}
		f := q.v("feature")
		if f != "1" && f != "2" {
			return bad("Invalid feature")
		}
		if q.v("enabled") == "false" {
			q.exec(`DELETE FROM "userFeatures" WHERE "userID"=$1 AND feature=$2`, raw, f)
		} else {
			q.exec(`INSERT INTO "userFeatures" ("userID",feature,"issuerUserID","timeSubmitted") VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING`, raw, f, admin, q.now)
		}
		return status(200)
	case "adduserastempvip":
		if admin == "" || enabled && q.v("channelVideoID") == "" {
			return status(400)
		}
		if !q.vip(admin) {
			return status(403)
		}
		if q.vip(raw) {
			return status(409)
		}
		if q.redis == nil {
			return status(503)
		}
		message := "Temp VIP removed"
		key := "vip.temp." + raw
		if enabled {
			v, e := q.details(q.v("channelVideoID"), false)
			if e != nil || v.AuthorID == "" {
				return result{404, "No channel found for videoID " + q.v("channelVideoID")}
			}
			must(q.redis.Set(q.ctx, key, v.AuthorID, 24*time.Hour).Err())
			message = "Temp VIP added on channel " + v.AuthorName
		} else {
			must(q.redis.Del(q.ctx, key).Err())
		}
		exec(q.ctx, q.privateExecutor(), `INSERT INTO private."tempVipLog" ("issuerUserID","targetUserID",enabled,"updatedAt") VALUES($1,$2,$3,$4)`, admin, raw, enabled, q.now)
		return ok(message)
	case "shadowbanuser":
		if admin == "" {
			return status(400)
		}
		if !q.vip(admin) {
			return status(403)
		}
		kind := 1
		if q.has("type") {
			kind, _ = strconv.Atoi(q.v("type"))
		}
		if kind < 1 {
			return status(400)
		}
		if !q.has("enabled") {
			enabled = true
		}
		cats, v := q.list("category", nil)
		if !v {
			return status(400)
		}
		if cats == nil {
			for k, d := range q.C.Categories {
				if d.Enabled {
					cats = append(cats, k)
				}
			}
		}
		return q.transaction(func() result {
			if enabled {
				if q.exec(`INSERT INTO "shadowBannedUsers" VALUES($1) ON CONFLICT DO NOTHING`, raw) == 0 && q.v("unHideOldSubmissions") == "false" {
					return status(409)
				}
			} else {
				if q.exec(`DELETE FROM "shadowBannedUsers" WHERE "userID"=$1`, raw) == 0 {
					return status(400)
				}
				kind = 0
			}
			if q.v("unHideOldSubmissions") != "false" {
				seen := map[string]bool{}
				for _, r := range q.all(`UPDATE "sponsorTimes" s SET "shadowHidden"=$1 WHERE s."userID"=$2 AND s.category=ANY($3::text[]) AND NOT EXISTS (SELECT 1 FROM "lockCategories" l WHERE l."videoID"=s."videoID" AND l.service=s.service AND l.category=s.category) RETURNING "videoID"`, kind, raw, pq.Array(cats)) {
					vid := str(r, "videoID")
					if !seen[vid] {
						seen[vid] = true
						q.invalidateVideo(vid)
					}
				}
			}
			q.after = append(q.after, func() { q.invalidate("go:ban:u:" + raw) })
			return status(200)
		})
	case "setusername":
		name := q.v("username")
		if !q.has("username") || raw == "undefined" || len([]rune(name)) > 64 {
			return status(400)
		}
		name = strings.Map(func(r rune) rune {
			if unicode.IsControl(r) {
				return -1
			}
			return r
		}, name)
		u := raw
		locked := 1
		if q.has("adminUserID") {
			if !isAdmin {
				return status(403)
			}
		} else {
			locked = 0
			u = q.user()
			if name == raw || len(name) > q.C.MinUserIDLength && q.one(`SELECT 1 FROM "userNames" WHERE "userID"=$1`, q.identity(q.ctx, name)) != nil {
				return status(400)
			}
			if q.one(`SELECT 1 FROM "userNames" WHERE "userID"=$1 AND locked=1 UNION ALL SELECT 1 FROM "shadowBannedUsers" WHERE "userID"=$1`, u) != nil {
				return status(200)
			}
			if q.redis != nil {
				acquired, err := q.redis.SetNX(q.ctx, "lock.setUsername:"+u, 1, time.Minute).Result()
				must(err)
				if !acquired {
					return result{429, "只能每分钟修改一次用户名"}
				}
			}
		}
		return q.transaction(func() result {
			old := q.one(`SELECT "userName" FROM "userNames" WHERE "userID"=$1 FOR UPDATE`, u)
			if old != nil && old["userName"] == name {
				return status(200)
			}
			if locked == 0 && name == u {
				if q.exec(`DELETE FROM "userNames" WHERE "userID"=$1`, u) == 0 {
					return status(200)
				}
			} else {
				q.exec(`INSERT INTO "userNames"("userID","userName",locked) VALUES($1,$2,$3) ON CONFLICT("userID") DO UPDATE SET "userName"=excluded."userName",locked=excluded.locked`, u, name, locked)
			}
			q.exec(`INSERT INTO private."userNameLogs"("userID","newUserName","oldUserName","updatedByAdmin","updatedAt") VALUES($1,$2,$3,$4,$5)`, u, name, str(old, "userName"), locked == 1, q.now)
			return ok(text(q.now))
		})
	}
	if id == "" {
		return msg(400, "Bad Format")
	}
	var cats, acts []string
	if q.name == "lockcategories" {
		cats = stringList(q.body["categories"])
		acts = []string{"skip", "mute"}
		if q.body["actionTypes"] != nil {
			acts = stringList(q.body["actionTypes"])
		}
		if len(cats) == 0 || len(acts) == 0 {
			return msg(400, "Bad Format")
		}
	}
	u := q.user()
	if !q.vip(u) {
		if q.name == "lockcategories" {
			return msg(403, "Must be a VIP to lock videos.")
		}
		if q.name == "segmentshift" {
			return msg(403, "Must be a VIP to perform this action.")
		}
		return msg(403, "Not a VIP")
	}
	return q.transaction(func() result {
		q.invalidateVideo(id)
		switch q.name {
		case "clearcache":
			return msg(200, "Cache cleared on video "+id)
		case "purgeallsegments":
			q.exec(`UPDATE "sponsorTimes" SET hidden=1 WHERE "videoID"=$1`, id)
			return status(200)
		case "segmentshift":
			a, b := num(q.val("startTime")), num(q.val("endTime"))
			cid := q.v("cid")
			if !decimal(q.val("startTime")) || !decimal(q.val("endTime")) || a < 0 || b <= a || q.has("cid") && !cidRE.MatchString(cid) {
				return msg(400, "Bad Format")
			}
			if cid == "" && num(q.one(`SELECT count(distinct cid) AS n FROM "sponsorTimes" WHERE "videoID"=$1`, id)["n"]) > 1 {
				return msg(400, "cid is required for a multi-part video")
			}
			q.exec(`UPDATE "sponsorTimes" SET "startTime"=CASE WHEN "startTime">=$2 AND "endTime"<=$3 THEN "startTime" ELSE "startTime"-least($3-$2,greatest(0,"startTime"-$2)) END,"endTime"=CASE WHEN "startTime">=$2 AND "endTime"<=$3 THEN "endTime" ELSE "endTime"-least($3-$2,greatest(0,"endTime"-$2)) END,votes=CASE WHEN "startTime">=$2 AND "endTime"<=$3 THEN -2 ELSE votes END WHERE "videoID"=$1 AND ($4='' OR cid=$4) AND "startTime"<"endTime" AND "endTime">=$2`, id, a, b, cid)
			return status(200)
		case "lockcategories":
			if !q.lock("category:" + id) {
				return status(429)
			}
			if q.r.Method == "DELETE" {
				q.exec(`DELETE FROM "lockCategories" WHERE "videoID"=$1 AND category=ANY($2::text[]) AND "actionType"=ANY($3::text[]) AND service='YouTube'`, id, pq.Array(cats), pq.Array(acts))
				return msg(200, "Removed lock categories entries for video "+id)
			}
			submitted := []string{}
			pairs := []M{}
			for _, cat := range cats {
				for _, act := range acts {
					if !q.C.supports(cat, act) {
						continue
					}
					if !slices.Contains(submitted, cat) {
						submitted = append(submitted, cat)
					}
					pairs = append(pairs, M{"category": cat, "actionType": act})
					if q.one(`SELECT 1 FROM "lockCategories" WHERE "videoID"=$1 AND category=$2 AND "actionType"=$3 AND service='YouTube'`, id, cat, act) == nil {
						q.exec(`INSERT INTO "lockCategories" ("videoID","userID","actionType",category,"hashedVideoID",reason,service) VALUES($1,$2,$3,$4,$5,$6,'YouTube')`, id, u, act, cat, sha(id), q.v("reason"))
					} else if q.v("reason") != "" {
						q.exec(`UPDATE "lockCategories" SET reason=$1,"userID"=$2 WHERE "videoID"=$3 AND category=$4 AND "actionType"=$5 AND service='YouTube'`, q.v("reason"), u, id, cat, act)
					}
				}
			}
			return ok(M{"submitted": submitted, "submittedValues": pairs})
		}
		return status(404)
	})
}
func (q *request) warning() result {
	u := q.v("userID")
	if u == "" {
		return msg(400, "Missing parameters")
	}
	issuer := q.identity(q.ctx, q.v("issuerUserID"))
	on := q.v("enabled") != "false"
	if issuer == "" {
		if on {
			return msg(403, "Not a VIP")
		}
		u = q.user()
	} else if !q.vip(issuer) {
		return msg(403, "Not a VIP")
	}
	kind := int(num(q.val("type")))
	reason := q.v("reason")
	return q.transaction(func() result {
		verb := "removed from"
		if on {
			old := q.one(`SELECT * FROM warnings WHERE "userID"=$1 AND "issuerUserID"=$2 AND type=$3 FOR UPDATE`, u, issuer, kind)
			if old == nil {
				if reason == "" {
					return msg(400, "Missing warning reason")
				}
				q.exec(`INSERT INTO warnings("userID","issueTime","issuerUserID",enabled,reason,type) VALUES($1,$2,$3,1,$4,$5)`, u, q.now, issuer, reason, kind)
				verb = "issued to"
			} else if num(old["enabled"]) == 0 && num(old["issueTime"]) > float64(q.now-int64(q.C.HoursAfterWarningExpires)*3600000) {
				q.exec(`UPDATE warnings SET enabled=1,reason=$1 WHERE "userID"=$2 AND "issueTime"=$3`, reason, u, old["issueTime"])
				verb = "re-enabled for"
			} else {
				return status(409)
			}
		} else {
			q.exec(`UPDATE warnings SET enabled=0 WHERE "userID"=$1 AND type=$2`, u, kind)
		}
		return msg(200, "Tip "+verb+" user '"+u+"'.")
	})
}
