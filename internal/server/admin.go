package server

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"mime"
	"net"
	"net/http"
	"net/url"
	"path/filepath"
	"strings"
	"time"
)

func (s *Server) serveAdmin(w http.ResponseWriter, r *http.Request) {
	h := w.Header()
	h.Set("Cache-Control", "private, no-store")
	h.Set("Content-Security-Policy", "default-src 'self'; script-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'")
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Referrer-Policy", "no-referrer")
	h.Set("X-Robots-Tag", "noindex, nofollow")
	if r.URL.Path == "/admin" {
		http.Redirect(w, r, "/admin/", http.StatusPermanentRedirect)
		return
	}
	p := strings.TrimPrefix(r.URL.Path, "/admin/")
	if !strings.HasPrefix(p, "api/") {
		if r.Method != "GET" && r.Method != "HEAD" {
			w.WriteHeader(405)
			return
		}
		switch strings.TrimSuffix(p, "/") {
		case "", "videos", "statistics", "sessions":
		case "users", "nodes":
			if s.C.Mode == "mirror" {
				http.NotFound(w, r)
				return
			}
		default:
			if strings.HasPrefix(p, "assets/") && filepath.IsLocal(p) && !strings.ContainsAny(p, `\:`) && !strings.Contains(p, "/.") && (strings.HasSuffix(p, ".js") || strings.HasSuffix(p, ".css")) {
				http.ServeFile(w, r, filepath.Join("web/dist/admin", p))
				return
			}
			http.NotFound(w, r)
			return
		}
		http.ServeFile(w, r, "web/dist/admin/index.html")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()
	ip, _, _ := net.SplitHostPort(r.RemoteAddr)
	if forwarded := strings.TrimSpace(strings.SplitN(r.Header.Get("X-Forwarded-For"), ",", 2)[0]); net.ParseIP(forwarded) != nil {
		ip = forwarded
	}
	q := &request{Server: s, w: w, r: r, ctx: ctx, d: s.db, now: time.Now().UnixMilli(), ip: ip, query: r.URL.Query(), name: strings.TrimPrefix(p, "api/")}
	defer func() {
		if x := recover(); x != nil {
			// Do not log request bodies, SQL parameters, or auth secrets.
			slog.Error("admin request failed", "method", r.Method)
			q.write(problem(500, "管理服务暂时不可用"))
		}
	}()
	q.write(q.adminAPI())
}

func adminHTTPS(r *http.Request) bool {
	return r.TLS != nil || strings.EqualFold(r.Header.Get("X-Forwarded-Proto"), "https")
}

func adminLocal(r *http.Request) bool {
	host := r.Host
	if h, _, err := net.SplitHostPort(host); err == nil {
		host = h
	}
	return host == "localhost" || net.ParseIP(strings.Trim(host, "[]")).IsLoopback()
}

func (q *request) adminAPI() result {
	r := q.r
	if r.Method != "GET" && r.Method != "POST" {
		return problem(405, "请求方法不支持")
	}
	if !adminHTTPS(r) && !adminLocal(r) {
		return problem(403, "请通过 HTTPS 或本机回环地址访问管理台")
	}
	// Browsers cannot send this header cross-origin without a successful preflight.
	if r.Header.Get("X-BSB-Admin") != "1" || r.Header.Get("Sec-Fetch-Site") == "cross-site" {
		return problem(403, "需要同源管理请求")
	}
	if origin := r.Header.Get("Origin"); origin != "" {
		u, err := url.Parse(origin)
		if err != nil || !strings.EqualFold(u.Host, r.Host) || !(u.Scheme == "https" && adminHTTPS(r) || u.Scheme == "http" && adminLocal(r) && !adminHTTPS(r)) {
			return problem(403, "请求来源不匹配")
		}
	}
	if r.Method == "POST" {
		kind, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type"))
		if kind != "application/json" || r.URL.RawQuery != "" {
			return problem(400, "请使用 JSON 请求体")
		}
		dec := json.NewDecoder(http.MaxBytesReader(q.w, r.Body, 16<<10))
		dec.UseNumber()
		if dec.Decode(&q.body) != nil || q.body == nil || dec.Decode(new(any)) != io.EOF {
			return problem(400, "请求内容无效")
		}
	}
	a := q.adminIdentity()
	if !a.configured() {
		return problem(503, "本节点未配置有效的管理员 ID 哈希，管理台已关闭")
	}
	if q.redis == nil {
		return problem(503, "管理会话需要启用 Redis")
	}
	route := r.Method + " " + q.name
	switch route {
	case "POST verify", "POST setup", "POST login":
		return q.adminAuthenticate(a)
	case "POST logout":
		return q.adminLogout(a)
	case "POST activity":
		return q.adminActivity(a)
	}
	authenticated, err := q.adminSession(a)
	if err != nil {
		return problem(503, "管理会话服务不可用")
	}
	if route == "GET session" {
		setup := !authenticated && q.one(`SELECT 1 FROM private.admin_credentials WHERE role=$1 AND id_hash=$2`, a.role, a.id) == nil
		return ok(M{"authenticated": authenticated, "setup": setup, "role": a.role})
	}
	if !authenticated {
		return problem(401, "登录已过期，请重新登录")
	}
	// Mirror administration is strictly local. Only explicitly shared routes
	// are reachable here, even while the public API is waiting for a snapshot.
	switch route {
	case "GET overview":
		return q.adminOverview()
	case "GET sessions", "POST sessions/revoke":
		return q.adminSessions(a)
	case "GET statistics":
		return q.adminStatistics()
	case "GET videos":
		if a.role == "mirror" && !q.mirror.ready.Load() {
			return problem(503, "镜像正在初始化，请等待首次同步完成")
		}
		return q.adminVideos()
	case "POST sync":
		if a.role != "mirror" {
			return problem(403, "仅镜像节点可请求同步")
		}
		if !q.mirror.syncing.Load() {
			signal(q.mirror.syncNow)
		}
		return ok(M{"ok": true})
	}
	if a.role == "mirror" {
		return problem(403, "镜像节点无此权限")
	}
	switch route {
	case "GET users":
		return q.adminUsers()
	case "POST user":
		return q.adminUser()
	case "POST segment":
		return q.adminSegment()
	case "GET backups":
		return q.adminBackups()
	case "POST backup":
		return q.adminBackup()
	case "GET nodes":
		return q.adminNodes()
	case "POST node":
		return q.adminNode()
	}
	return problem(404, "管理接口不存在")
}

func (q *request) adminOverview() result {
	st := q.mirror.status()
	st["commit"] = Commit
	st["started"] = iso(q.started.UnixMilli())
	st["nodeID"] = q.mirror.node.ID
	if q.C.Mode == "mirror" {
		st["upstream"] = q.C.Mirror.PrimaryURL
		uploads := &q.mirror.uploadStats
		st["uploads"] = M{"queued": len(q.mirror.uploads), "capacity": cap(q.mirror.uploads), "batches": uploads.batches.Load(), "events": uploads.events.Load(), "failed": uploads.failed.Load(), "rejected": uploads.rejected.Load(), "durationMs": uploads.durationMs.Load(), "lastSuccess": uploads.lastSuccess.Load()}
		st["downloadSize"] = q.mirror.downloadSize.Load()
		st["downloaded"] = q.mirror.downloaded.Load()
		st["name"] = q.C.Mirror.Name
		st["intervalMs"] = q.C.Mirror.IntervalMs
		// The durable replica cursor is also available between startup and the first poll.
		row := q.one(`SELECT value->>'cursor' AS cursor, value->>'epoch' AS epoch FROM private.mirror_state WHERE key='replica'`)
		st["epoch"] = row["epoch"]
		if row["cursor"] != nil {
			st["cursor"] = row["cursor"]
		}
		if st["lastSuccess"] == nil {
			st["lastSuccess"] = state(q.ctx, q.d, "lastSuccess")
		}
	} else {
		st["nodes"] = q.one(`SELECT count(*) FILTER (WHERE enabled) AS enabled,
			count(*) FILTER (WHERE ` + mirrorOnlineSQL + `) AS online FROM private.mirror`)
		st["published"] = text(state(q.ctx, q.d, "published"))
		st["snapshot"] = q.one(`SELECT value->>'createdAt' AS created, value->>'cursor' AS cursor FROM private.mirror_state WHERE key='snapshot'`)
		st["backingUp"] = q.mirror.backingUp.Load()
		st["lastViewTxMs"] = q.mirror.lastViewTxMs.Load()
		st["lastWriteTxMs"] = q.mirror.lastWriteTxMs.Load()
	}
	return ok(st)
}
