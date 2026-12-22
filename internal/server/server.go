package server

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/netip"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"runtime/debug"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	_ "time/tzdata"

	"github.com/redis/go-redis/v9"
	"golang.org/x/sync/singleflight"
)

var requestID = regexp.MustCompile(`^[A-Za-z0-9._-]+$`)
var Commit = "unknown"
var ReleaseTag string

// A branch build must keep its revision even if the same commit has a release tag.
func buildVersion() string {
	if ReleaseTag != "" {
		return ReleaseTag
	}
	return Commit
}

var shanghai, _ = time.LoadLocation("Asia/Shanghai")

func iso(ms int64) string   { return time.UnixMilli(ms).UTC().Format("2006-01-02T15:04:05.000Z") }
func dayOf(ms int64) string { return time.UnixMilli(ms).In(shanghai).Format(time.DateOnly) }
func midnight(day string) int64 {
	t, _ := time.ParseInLocation(time.DateOnly, day, shanghai)
	return t.UnixMilli()
}

const dayMS int64 = 86400000

func encode(v any) []byte {
	var buf bytes.Buffer
	e := json.NewEncoder(&buf)
	e.SetEscapeHTML(false)
	must(e.Encode(v))
	return bytes.TrimSuffix(buf.Bytes(), []byte{'\n'})
}
func hash(s string, n int) string {
	var b [64]byte
	v := []byte(s)
	for range n {
		h := sha256.Sum256(v)
		hex.Encode(b[:], h[:])
		v = b[:]
	}
	return string(v)
}
func sha(s string) string { return hash(s, 1) }
func uuid() string {
	var b [16]byte
	if _, e := rand.Read(b[:]); e != nil {
		panic(e)
	}
	b[6] = b[6]&15 | 64
	b[8] = b[8]&63 | 128
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[:4], b[4:6], b[6:8], b[8:10], b[10:])
}

type Server struct {
	selectingReputation     atomic.Bool
	reputationRetryAt       atomic.Int64
	apiMu                   sync.Mutex
	previews                previewQuota
	nextAPI                 time.Time
	C                       Config
	db, privateDB, replica  *sql.DB
	redis, redisRead        *redis.Client
	pgRetryAt, redisRetryAt atomic.Int64
	client                  *http.Client
	ctx                     context.Context
	stop                    context.CancelFunc
	wg                      sync.WaitGroup
	started                 time.Time
	count                   atomic.Int64
	cache                   *cache
	flight                  singleflight.Group
	limits                  sync.Map
	version                 string
	views                   *viewQueue
	mirror                  *mirrorService
	stats                   *statistics
	traffic                 nodeTraffic
	ota                     otaCache
	adminID                 adminIdentity
	refreshing              sync.Map
	cidProxies              sync.Map
}

func New(c Config) (*Server, error) {
	if e := c.Validate(); e != nil {
		return nil, e
	}
	ctx, cancel := context.WithCancel(context.Background())
	c.trustedProxyPrefixes, _ = parseTrustedProxies(c.TrustedProxies)
	s := &Server{C: c, ctx: ctx, stop: cancel, started: time.Now(), client: &http.Client{Timeout: 10 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}, version: sha(string(encode(c.Categories)))[:16]}
	s.adminID = (&request{Server: s}).adminIdentity()
	s.cache = newCache(c.Redis.ClientCacheSize)
	var err error
	s.db, err = connect(ctx, c)
	if err != nil {
		cancel()
		return nil, err
	}
	success := false
	defer func() {
		if !success {
			s.Close()
		}
	}()
	private := c.Postgres
	if c.PostgresPrivateMax > 0 {
		private.Max = c.PostgresPrivateMax
	}
	if s.privateDB, err = openPool(private, false); err != nil {
		return nil, err
	}
	if c.PostgresReadOnly.Enabled {
		if s.replica, err = openPool(c.PostgresReadOnly, true); err != nil {
			return nil, err
		}
		if err = s.replica.PingContext(ctx); err != nil {
			if !c.PostgresReadOnly.FallbackOnFail {
				return nil, err
			}
			s.pgRetryAt.Store(time.Now().Add(30 * time.Second).UnixMilli())
		}
	}
	if c.Redis.Enabled {
		s.redis = redisClient(c.Redis)
		if err = s.redis.Ping(ctx).Err(); err != nil {
			return nil, err
		}
		if c.RedisRead.Enabled {
			s.redisRead = redisClient(c.RedisRead)
		}
	}
	s.stats = &statistics{phase: "idle"}
	s.mirror = &mirrorService{s: s}
	s.views = newViewQueue(s)
	if err = s.start(); err != nil {
		return nil, err
	}
	success = true
	return s, nil
}
func (s *Server) Close() {
	s.stop()
	s.wg.Wait()
	s.cidProxies.Range(func(_, value any) bool {
		value.(*http.Client).CloseIdleConnections()
		return true
	})
	if s.mirror != nil && s.mirror.client != nil {
		s.mirror.client.CloseIdleConnections()
	}
	if s.redis != nil {
		s.redis.Close()
	}
	if s.redisRead != nil {
		s.redisRead.Close()
	}
	if s.privateDB != nil {
		s.privateDB.Close()
	}
	if s.replica != nil {
		s.replica.Close()
	}
	if s.db != nil {
		s.db.Close()
	}
}
func (s *Server) run(f func()) { s.wg.Add(1); go func() { defer s.wg.Done(); f() }() }

type result struct {
	code int
	body any
}

func ok(v any) result                { return result{200, v} }
func status(n int) result            { return result{n, http.StatusText(n)} }
func problem(n int, m string) result { return result{n, M{"error": m}} }
func bad(m string) result            { return result{400, m} }

type request struct {
	downloaded int64
	reports    *[]report
	*Server
	r              *http.Request
	w              http.ResponseWriter
	ctx            context.Context
	d              executor
	body           M
	query          map[string][]string
	name, tail, ip string
	now            int64
	raw            []byte
	after          []func()
	replay         bool
}

func (q *request) val(k string) any {
	if a := q.query[k]; len(a) > 0 {
		if len(a) > 1 {
			return a
		}
		return a[0]
	}
	return q.body[k]
}
func (q *request) v(k string) string {
	switch v := q.val(k).(type) {
	case string:
		return v
	case json.Number, bool, float64, int:
		return text(v)
	}
	return ""
}
func (q *request) has(k string) bool { _, b := q.body[k]; return q.query[k] != nil || b }
func (q *request) fields(keys string) bool {
	a := strings.Fields(keys)
	for k := range q.query {
		if !slices.Contains(a, k) {
			return false
		}
	}
	for k := range q.body {
		if !slices.Contains(a, k) {
			return false
		}
	}
	return true
}
func (q *request) all(query string, params ...any) []M    { return rows(q.ctx, q.d, query, params...) }
func (q *request) one(query string, params ...any) M      { return one(q.ctx, q.d, query, params...) }
func (q *request) exec(query string, params ...any) int64 { return exec(q.ctx, q.d, query, params...) }
func (q *request) transaction(fn func() result) result {
	if _, ok := q.d.(*sql.Tx); ok {
		return fn()
	}
	tx, e := q.db.BeginTx(q.ctx, nil)
	must(e)
	defer tx.Rollback()
	old := q.d
	q.d = tx
	defer func() { q.d = old }()
	r := fn()
	if r.code < 400 {
		must(tx.Commit())
		for _, f := range q.after {
			f()
		}
	}
	return r
}
func (q *request) lock(key string) bool {
	return q.one(`SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) AS ok`, key)["ok"] == true
}
func (q *request) cacheFor(seconds int64) {
	if seconds <= 0 {
		q.w.Header().Set("Cache-Control", "no-store")
		return
	}
	q.w.Header().Set("Cache-Control", fmt.Sprintf("public, max-age=%d, s-maxage=%d", min(60, seconds), seconds))
}
func (q *request) write(r result) {
	if r.code == 0 {
		r = status(500)
	}
	var b []byte
	switch a := r.body.(type) {
	case string:
		b = []byte(a)
		q.w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	case []byte:
		b = a
		q.w.Header().Set("Content-Type", "application/json; charset=utf-8")
	case nil:
	default:
		b = encode(a)
		q.w.Header().Set("Content-Type", "application/json; charset=utf-8")
	}
	q.w.WriteHeader(r.code)
	if q.r.Method != "HEAD" && r.code != 304 && r.code != 204 {
		_, _ = q.w.Write(b)
	}
}
func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	// Never apply public API CORS, write forwarding or the mirror readiness gate to admin.
	if r.URL.Path == "/admin" || strings.HasPrefix(r.URL.Path, "/admin/") {
		s.serveAdmin(w, r)
		return
	}
	start := time.Now()
	s.count.Add(1)
	defer s.count.Add(-1)
	h := w.Header()
	h.Set("Access-Control-Allow-Origin", "*")
	h.Set("Access-Control-Allow-Methods", "*")
	h.Set("Access-Control-Allow-Headers", "*, Authorization")
	h.Set("Access-Control-Expose-Headers", "X-Mirror-Write-Status, X-Mirror-Operation-ID")
	if raw := r.Header.Get("X-Request-ID"); len(raw) >= 8 && len(raw) <= 128 && requestID.MatchString(raw) {
		h.Set("X-Request-ID", raw)
	} else {
		h.Set("X-Request-ID", uuid())
	}
	if r.Method == "OPTIONS" {
		w.WriteHeader(204)
		return
	}
	if !strings.HasPrefix(strings.ToLower(r.URL.Path), "/api/") {
		s.web(w, r)
		return
	}
	h.Set("Content-Security-Policy", "script-src 'none'; object-src 'none'")
	name, tail, _ := strings.Cut(strings.Trim(r.URL.Path[5:], "/"), "/")
	name = strings.ToLower(name)
	if name == "videolabels" && strings.EqualFold(tail, "batch") {
		name, tail = "videolabels/batch", ""
	}
	s.traffic.record(start.UnixMilli(), r.Method, name)
	if name == "mirror" || name == "update" || name == "videolabels/batch" || isPanel(name) {
		h.Set("Cache-Control", "no-store")
	}
	ip := s.clientIP(r)
	if s.C.Mode == "test" {
		ip = "127.0.0.1"
	}
	timeout := 15 * time.Second
	if name == "cidreplacement" {
		timeout = 90 * time.Second
	}
	ctx, cancel := context.WithTimeout(r.Context(), timeout)
	defer cancel()
	q := &request{Server: s, r: r, w: w, ctx: ctx, d: s.db, query: r.URL.Query(), name: name, tail: tail, ip: ip, now: start.UnixMilli(), body: M{}}
	defer func() {
		if x := recover(); x != nil {
			if r.Context().Err() != nil {
				return
			}
			if f, ok := x.(dbFailure); ok {
				slog.Error("database request failed", "route", name, "error", f.error)
			} else {
				slog.Error("request failed", "route", name, "stack", string(debug.Stack()))
			}
			q.write(status(500))
		}
		if time.Since(start) > time.Duration(s.C.MaxResponseTime)*time.Millisecond {
			slog.Warn("slow request", "route", name, "elapsed", time.Since(start))
		}
	}()
	for _, key := range []string{"actionType", "category", "value", "UUID"} {
		if array := q.query[key+"[]"]; array != nil {
			q.query[key] = append(q.query[key], array...)
			delete(q.query, key+"[]")
		}
	}
	if r.ContentLength != 0 {
		limit := int64(100 << 10)
		if name == "mirror" {
			limit = int64(s.C.Mirror.RequestMaxBytes)
		}
		raw, e := io.ReadAll(http.MaxBytesReader(w, r.Body, limit))
		if e != nil {
			q.write(status(413))
			return
		}
		q.raw = raw
		if len(raw) > 0 {
			dec := json.NewDecoder(bytes.NewReader(raw))
			dec.UseNumber()
			if dec.Decode(&q.body) != nil || q.body == nil || !errors.Is(dec.Decode(new(any)), io.EOF) {
				q.write(status(400))
				return
			}
		}
	}
	if name == "mirror" {
		s.mirror.serve(q)
		return
	}
	if s.C.Mode == "mirror" && !s.mirror.ready.Load() && !slices.Contains([]string{"ready", "status", "capabilities"}, name) {
		q.write(problem(503, "Mirror is initializing"))
		return
	}
	q.write(q.dispatch())
}
func (s *Server) web(w http.ResponseWriter, r *http.Request) {
	if r.Method != "GET" && r.Method != "HEAD" {
		http.NotFound(w, r)
		return
	}
	p := strings.TrimSuffix(r.URL.Path, "/")
	if p == "" || p == "/rank" || p == "/community" || p == "/install" || p == "/mirrors" {
		p = "/index.html"
	}
	if strings.Contains(p, "/.") || strings.Contains(p, "\\") || path.Clean(p) != p || strings.EqualFold(p, "/api") {
		http.NotFound(w, r)
		return
	}
	file := filepath.Join("web/dist", p)
	st, e := os.Stat(file)
	if e != nil || !st.Mode().IsRegular() {
		http.NotFound(w, r)
		return
	}
	h := w.Header()
	if strings.HasPrefix(p, "/assets/") {
		h.Set("Cache-Control", "public, max-age=31536000, immutable")
	} else {
		h.Set("Cache-Control", "no-cache")
	}
	http.ServeFile(w, r, file)
}

func (s *Server) isTrustedProxy(remoteAddr string) bool {
	if len(s.C.trustedProxyPrefixes) == 0 {
		return false
	}
	host := remoteAddr
	if h, _, err := net.SplitHostPort(remoteAddr); err == nil {
		host = h
	}
	addr, err := netip.ParseAddr(strings.Trim(host, "[]"))
	if err != nil {
		return false
	}
	addr = addr.Unmap()
	for _, p := range s.C.trustedProxyPrefixes {
		if p.Contains(addr) {
			return true
		}
	}
	return false
}

func (s *Server) clientIP(r *http.Request) string {
	ip, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		ip = r.RemoteAddr
	}
	if !s.isTrustedProxy(ip) {
		return ip
	}
	xff := strings.Join(r.Header.Values("X-Forwarded-For"), ",")
	if xff == "" {
		return ip
	}
	parts := strings.Split(xff, ",")
	for i := len(parts) - 1; i >= 0; i-- {
		candidate := strings.TrimSpace(parts[i])
		if net.ParseIP(candidate) == nil {
			break
		}
		ip = candidate
		if !s.isTrustedProxy(candidate) {
			break
		}
	}
	return ip
}
func isPanel(name string) bool {
	return slices.Contains([]string{"overview", "leaderboard", "contributionstats", "communitystats"}, name)
}
func (q *request) dispatch() result {
	// This POST is a local read on both primary and mirror nodes.
	if q.name == "videolabels/batch" {
		if q.r.Method != http.MethodPost {
			q.w.Header().Set("Allow", "POST, OPTIONS")
			return status(405)
		}
		return q.batchLabels()
	}
	method := q.r.Method
	if method == "HEAD" {
		method = "GET"
	}
	if q.tail != "" && !slices.Contains([]string{"status", "skipsegments", "videolabels", "lockcategories", "portvideo", "featureflag"}, q.name) {
		return status(404)
	}
	if strings.Contains(q.tail, "/") || q.tail != "" && method != "GET" {
		return status(404)
	}
	write := method != "GET" || q.name == "voteonsponsortime" || q.name == "viewedvideosponsortime"
	if q.r.Method == "HEAD" && write {
		return status(405)
	}
	if write && q.C.Mode == "mirror" && !q.replay {
		return q.mirror.forward(q)
	}
	if (q.name == "voteonsponsortime" || q.name == "viewedvideosponsortime") && (method == "POST" || method == "GET") {
		view := q.name == "viewedvideosponsortime"
		lim := q.C.RateLimit.Vote
		if view {
			lim = q.C.RateLimit.View
		}
		if q.C.RedisRateLimit && !q.allow(lim) && (view || !q.vip(q.user())) {
			return result{lim.StatusCode, lim.Message}
		}
		if view {
			return q.view()
		}
		return q.vote()
	}
	if method == "GET" {
		if isPanel(q.name) {
			if !q.allow(Limit{Max: 60, WindowMs: 60000}) {
				return status(429)
			}
			return q.panel()
		}
		switch q.name {
		case "skipsegments", "videolabels", "segmentinfo", "searchsegments", "lockcategories", "lockreason", "portvideo":
			return q.readSegments()
		case "getusername", "userid", "userinfo", "userstats", "isuservip", "getviewsforuser", "getsavedtimeforuser", "wrapped":
			return q.users()
		case "ready", "capabilities", "status", "ota", "update", "featureflag":
			return q.system()
		case "cidreplacement":
			return q.cid()
		}
	} else if method == "POST" {
		switch q.name {
		case "skipsegments":
			return q.submit()
		case "update":
			return q.publishRelease()
		case "portvideo", "voteport", "updateportedsegments":
			return q.port()
		case "cidreplacement":
			return q.cid()
		case "setusername", "lockcategories", "shadowbanuser", "warnuser", "adduserasvip", "adduserastempvip", "segmentshift", "clearcache", "purgeallsegments", "feature":
			return q.manage()
		}
	} else if method == "DELETE" && q.name == "lockcategories" {
		return q.manage()
	}
	return status(404)
}
