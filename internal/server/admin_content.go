package server

import (
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/lib/pq"
)

type contentPage struct {
	page, limit    int
	search, filter string
}

func (q *request) contentPage() (contentPage, bool) {
	p := contentPage{page: 1, limit: 20}
	for k, vs := range q.query {
		if len(vs) != 1 {
			return p, false
		}
		v := vs[0]
		switch k {
		case "page", "limit":
			n, err := strconv.Atoi(v)
			if err != nil || n < 1 || n > 500 || k == "limit" && n > 50 {
				return p, false
			}
			if k == "page" {
				p.page = n
			} else {
				p.limit = n
			}
		case "q":
			if !utf8.ValidString(v) || utf8.RuneCountInString(v) > 128 || strings.ContainsRune(v, 0) {
				return p, false
			}
			p.search = strings.TrimSpace(v)
		case "filter":
			p.filter = v
		default:
			return p, false
		}
	}
	return p, true
}

var likeEscaper = strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`)

func escapeLike(s string) string {
	return "%" + likeEscaper.Replace(strings.ToLower(s)) + "%"
}

func (p contentPage) args() []any {
	args := []any{p.limit + 1, (p.page - 1) * p.limit}
	if p.search != "" {
		args = append(args, p.search)
	}
	return args
}

func (p contentPage) result(rows []M) result {
	return ok(M{"items": rows[:min(len(rows), p.limit)], "page": p.page, "limit": p.limit, "hasMore": len(rows) > p.limit && p.page < 500})
}

func (q *request) adminVideos() result {
	p, valid := q.contentPage()
	if !valid {
		return problem(400, "搜索或分页参数无效")
	}
	fields := `s."videoID",s.cid,s."UUID",s."startTime",s."endTime",s.category,s."actionType",s.votes,s.locked<>0 AS locked,v.title,v.part`
	where := `s.service='YouTube'`
	if q.C.Mode == "mirror" {
		where += ` AND s.hidden=0 AND s."shadowHidden"=0 AND s.votes > -2
			AND NOT EXISTS (SELECT 1 FROM public."unlistedVideos" u WHERE u."videoID"=s."videoID" AND u.service=s.service)`
	} else {
		fields += `,s."userID",s."timeSubmitted",s.views,s.hidden<>0 AS hidden,s."shadowHidden"<>0 AS "shadowHidden"`
	}
	switch p.filter {
	case "":
	case "locked":
		where += ` AND s.locked<>0`
	case "hidden":
		if q.C.Mode == "mirror" {
			return problem(403, "镜像站只能查看公开片段")
		}
		where += ` AND (s.hidden<>0 OR s."shadowHidden"<>0 OR s.votes<=-2)`
	default:
		return problem(400, "片段筛选条件无效")
	}
	args := p.args()
	switch {
	case p.search == "":
	case uuidRE.MatchString(p.search):
		where += ` AND s."UUID"=$3`
	case bvRE.MatchString(p.search):
		where += ` AND s."videoID"=$3`
	default:
		where += ` AND (s."videoID"=$3 OR lower(v.title) LIKE $4 ESCAPE '\')`
		args = append(args, escapeLike(p.search))
	}
	return p.result(q.all(`SELECT `+fields+`
		FROM public."sponsorTimes" s LEFT JOIN public."videoInfo" v USING ("videoID",cid)
		WHERE `+where+` ORDER BY s."timeSubmitted" DESC,s."UUID" DESC LIMIT $1 OFFSET $2`, args...))
}

func (q *request) adminSegment() result {
	if q.C.Mode == "mirror" {
		return problem(403, "镜像站不能修改片段")
	}
	id, _ := q.body["UUID"].(string)
	field, _ := q.body["field"].(string)
	enabled, valid := q.body["enabled"].(bool)
	if !uuidRE.MatchString(id) || !valid || len(q.body) != 3 || field != "hidden" && field != "locked" {
		return problem(400, "片段 UUID、操作或状态无效")
	}
	return q.transaction(func() result {
		row := q.one(`UPDATE public."sponsorTimes" SET `+field+`=$1 WHERE "UUID"=$2 AND service='YouTube'
			RETURNING "videoID","userID"`, integer(enabled), id)
		if row == nil {
			return problem(404, "找不到该片段")
		}
		q.invalidateVideo(str(row, "videoID"))
		q.after = append(q.after, func() { q.invalidate("go:rep:" + str(row, "userID")) })
		return ok(M{"UUID": id, field: enabled})
	})
}

// Users have no central account table. Limit each ordered index scan before
// combining the sources, including contributors who have never chosen a name.
var contentUserSources = []string{`public."sponsorTimes"`, `public."userNames"`, `public."vipUsers"`, `public."shadowBannedUsers"`}

func (q *request) adminUsers() result {
	if q.C.Mode == "mirror" {
		return problem(403, "镜像站不能查看用户")
	}
	p, valid := q.contentPage()
	if !valid {
		return problem(400, "搜索或分页参数无效")
	}
	args := p.args()
	sources := contentUserSources
	where := `"userID" ~ '^[0-9a-f]{64}$'`
	switch {
	case p.search == "":
	case userRE.MatchString(p.search):
		where = `"userID"=$3`
	default:
		args[2] = escapeLike(p.search)
		sources = []string{`public."userNames"`}
		where += ` AND lower("userName") LIKE $3 ESCAPE '\'`
	}
	switch p.filter {
	case "":
	case "vip", "shadowBanned":
		if p.search != "" && !userRE.MatchString(p.search) {
			where += ` AND "userID" IN (SELECT "userID" FROM public."` + p.filter + `Users")`
		} else {
			sources = []string{`public."` + p.filter + `Users"`}
		}
	default:
		return problem(400, "用户筛选条件无效")
	}
	var parts []string
	for _, source := range sources {
		parts = append(parts, `(SELECT DISTINCT "userID" FROM `+source+` WHERE `+where+` ORDER BY "userID" LIMIT ($1::int+$2::int))`)
	}
	return p.result(q.all(`WITH ids AS MATERIALIZED (
		SELECT "userID" FROM (`+strings.Join(parts, " UNION ")+`) AS candidates ORDER BY "userID" LIMIT $1 OFFSET $2
	) SELECT i."userID",n."userName",v."userID" IS NOT NULL AS vip,b."userID" IS NOT NULL AS "shadowBanned",
		s.submissions,s."lastSubmission"
		FROM ids i LEFT JOIN public."userNames" n USING ("userID")
		LEFT JOIN public."vipUsers" v USING ("userID") LEFT JOIN public."shadowBannedUsers" b USING ("userID")
		CROSS JOIN LATERAL (SELECT count(*) AS submissions,max("timeSubmitted") AS "lastSubmission"
			FROM public."sponsorTimes" WHERE "userID"=i."userID") s ORDER BY i."userID"`, args...))
}

func (q *request) adminUser() result {
	if q.C.Mode == "mirror" {
		return problem(403, "镜像站不能修改用户")
	}
	id, _ := q.body["userID"].(string)
	field, _ := q.body["field"].(string)
	enabled, valid := q.body["enabled"].(bool)
	if !userRE.MatchString(id) || !valid || field != "vip" && field != "shadowBanned" || !q.fields("userID field enabled includeExisting") {
		return problem(400, "公开用户 ID、操作或状态无效")
	}
	includeExisting := true
	if v, exists := q.body["includeExisting"]; exists {
		includeExisting, valid = v.(bool)
		if !valid || field != "shadowBanned" {
			return problem(400, "历史投稿选项无效")
		}
	}
	return q.transaction(func() result {
		if !q.lock("admin:user:" + id) {
			return problem(409, "正在修改该用户，请稍后重试")
		}
		var checks []string
		for _, source := range contentUserSources {
			checks = append(checks, `SELECT 1 FROM `+source+` WHERE "userID"=$1`)
		}
		if q.one(strings.Join(checks, " UNION ALL ")+" LIMIT 1", id) == nil {
			return problem(404, "找不到该用户")
		}
		table := `public."` + field + `Users"`
		if enabled {
			q.exec(`INSERT INTO `+table+` ("userID") VALUES ($1) ON CONFLICT DO NOTHING`, id)
		} else if q.exec(`DELETE FROM `+table+` WHERE "userID"=$1`, id) == 0 {
			return ok(M{"userID": id, field: false})
		}
		if field == "shadowBanned" && includeExisting {
			if r := q.adminShadowSubmissions(id, enabled); r.code != 200 {
				return r
			}
		}
		q.after = append(q.after, func() { q.invalidate("go:rep:"+id, "go:vip:"+id, "go:ban:u:"+id) })
		return ok(M{"userID": id, field: enabled})
	})
}

// Match shadowBanUser's category exclusions. Bound the transaction and the
// corresponding replication payload, and leave other shadow types untouched.
func (q *request) adminShadowSubmissions(id string, enabled bool) result {
	var categories []string
	for k, c := range q.C.Categories {
		if c.Enabled {
			categories = append(categories, k)
		}
	}
	rows := q.all(`SELECT s."UUID",s."videoID" FROM public."sponsorTimes" s
		WHERE s."userID"=$1 AND s."shadowHidden"=$2 AND s.category=ANY($3::text[])
		AND NOT EXISTS (SELECT 1 FROM public."lockCategories" l WHERE l."videoID"=s."videoID" AND l.service=s.service AND l.category=s.category)
		LIMIT 501 FOR UPDATE`, id, integer(!enabled), pq.Array(categories))
	if len(rows) > 500 {
		return problem(409, "涉及超过 500 条历史投稿，请取消勾选同步历史投稿后重试")
	}
	if len(rows) == 0 {
		return status(200)
	}
	ids := make([]string, 0, len(rows))
	videos := map[string]bool{}
	for _, r := range rows {
		ids = append(ids, str(r, "UUID"))
		videos[str(r, "videoID")] = true
	}
	q.exec(`UPDATE public."sponsorTimes" SET "shadowHidden"=$1 WHERE "UUID"=ANY($2::text[])`, integer(enabled), pq.Array(ids))
	for video := range videos {
		q.invalidateVideo(video)
	}
	return status(200)
}
