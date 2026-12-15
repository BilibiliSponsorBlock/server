package server

import (
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"
)

func (q *request) adminNodes() result {
	page, limit := 1, 20
	if q.has("page") {
		page, _ = strconv.Atoi(q.v("page"))
	}
	if q.has("limit") {
		limit, _ = strconv.Atoi(q.v("limit"))
	}
	if !q.fields("q page limit") || len(q.query["q"]) > 1 || page < 1 || page > 10000 || limit < 1 || limit > 100 {
		return problem(400, "节点列表参数无效")
	}
	search := q.v("q")
	if !utf8.ValidString(search) || utf8.RuneCountInString(search) > 200 || strings.IndexFunc(search, unicode.IsControl) >= 0 {
		return problem(400, "搜索内容不能超过 200 个字符或包含控制字符")
	}
	search = strings.TrimSpace(search)
	const filter = ` FROM private.mirror WHERE $1 = '' OR strpos(lower(name),lower($1)) > 0
		OR strpos(lower(url),lower($1)) > 0 OR strpos(id::text,lower($1)) > 0`
	total := q.one(`SELECT count(*) AS n`+filter, search)["n"]
	// Project only directory fields and bounded scalar status labels. The node
	// controls its report; do not forward the status document or credentials.
	items := q.all(`SELECT id::text,name,url,created_at AS "createdAt",last_seen AS "lastSeen",
		verified_at AS "verifiedAt",acknowledged_cursor AS cursor,enabled,public_key IS NOT NULL AS bound,
		public_key IS NULL AND coalesce(status->>'invited'='true',false) AS invited,
		NOT enabled AND public_key IS NULL AND token IS NOT NULL AND coalesce(status->>'invited'='true',false) AS pending,
		coalesce(status->>'ready'='true',false) AS ready,
		coalesce(enabled AND verified_at>now()-interval '10 minutes' AND last_seen>now()-interval '15 minutes'
			AND status->>'ready'='true',false) AS online,
		CASE WHEN status->>'commit' ~ '^[A-Za-z0-9_.+-]{1,80}$' THEN status->>'commit' END AS commit,
		CASE WHEN status->>'phase' ~ '^[A-Za-z0-9_.-]{1,40}$' THEN status->>'phase' END AS phase`+filter+`
		ORDER BY created_at DESC,id LIMIT $2 OFFSET $3`, search, limit, (page-1)*limit)
	return ok(M{"items": items, "total": total, "page": page, "limit": limit})
}

func (q *request) adminNode() result {
	if len(q.query) != 0 {
		return problem(400, "请在请求正文中提供节点操作参数")
	}
	switch q.body["action"] {
	case "invite":
		// Never accept a caller-supplied ID, even if a listed invitation has
		// since been claimed and its temporary ID no longer exists.
		name, valid := q.body["name"].(string)
		if !q.fields("action name") || q.has("name") && !valid {
			return problem(400, "邀请参数无效，只能指定名称")
		}
		if !utf8.ValidString(name) || strings.IndexFunc(name, unicode.IsControl) >= 0 || len(name) > 100 {
			return problem(400, "邀请名称不能超过 100 字节或包含控制字符")
		}
		token, err := createMirrorInvitation(q.db, strings.TrimSpace(name))
		if err != nil {
			return problem(500, "签发镜像邀请失败")
		}
		id, _, _ := strings.Cut(token, ".")
		return ok(M{"id": id, "token": token})
	case "revoke":
		id, _ := q.body["id"].(string)
		if !q.fields("action id") || !uuidPattern.MatchString(id) {
			return problem(400, "请提供有效的节点或邀请 UUID")
		}
		res, err := q.d.ExecContext(q.ctx, `UPDATE private.mirror SET enabled=false,token=NULL,verified_at=NULL,url=NULL WHERE id=$1`, id)
		if err != nil {
			return problem(500, "撤销镜像授权失败")
		}
		n, err := res.RowsAffected()
		if err != nil {
			return problem(500, "无法确认撤销结果，请刷新列表")
		}
		if n == 0 {
			return problem(404, "节点不存在或邀请已被领取，请刷新列表")
		}
		return ok(M{"ok": true})
	default:
		return problem(400, "不支持的节点操作")
	}
}
