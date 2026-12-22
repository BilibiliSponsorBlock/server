package server

import (
	"bytes"
	"net/http"
	"net/http/httptest"
	"os"
	"slices"
	"strings"
	"testing"
	"time"
)

func TestAdminIdentity(t *testing.T) {
	raw, digest := NewAdminID()
	a := adminIdentity{id: digest}
	if !a.configured() || !a.matches(raw) || a.matches(digest) || a.matches("") || a.matches(raw+"x") {
		t.Fatal("only the original administrator ID should match")
	}
	for _, id := range []string{"", "example", strings.Repeat("G", 64), strings.Repeat("A", 64)} {
		if (adminIdentity{id: id}).configured() {
			t.Error("accepted invalid administrator configuration")
		}
	}
	if slices.Contains(businessTables, "private.admin_credentials") {
		t.Fatal("local credentials cannot be replicated")
	}
	t.Setenv("mode", "mirror")
	t.Setenv("mirror_enabled", "true")
	t.Setenv("mirror_token", uuid()+"."+strings.Repeat("A", 43))
	t.Setenv("mirror_publicURL", "https://mirror.example.org")
	t.Setenv("mirror_primaryURL", "https://primary.example.org")
	t.Setenv("adminUserID", sha("primary"))
	t.Setenv("mirror_adminUserID", digest)
	c, err := Load("../../config/ci.json5")
	if err != nil || c.AdminUserID != "" || c.Mirror.AdminUserID != digest {
		t.Fatalf("mirror admin configuration: %v", err)
	}
}

func TestAdminPages(t *testing.T) {
	t.Chdir(t.TempDir())
	if err := os.MkdirAll("web/dist/admin/assets", 0755); err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{"index.html", "assets/app.js", "assets/app.css"} {
		if err := os.WriteFile("web/dist/admin/"+path, []byte("admin"), 0644); err != nil {
			t.Fatal(err)
		}
	}
	s := &Server{}
	if w := call(s, "GET", "/admin", nil); w.Code != 308 || w.Header().Get("Location") != "/admin/" {
		t.Fatal("missing redirect")
	}
	for _, role := range []string{"production", "mirror"} {
		s.C.Mode = role
		for _, path := range []string{"", "statistics", "sessions", "videos", "assets/app.js", "assets/app.css", "users/", "nodes"} {
			w := call(s, "GET", "/admin/"+path, nil)
			if role == "mirror" && (path == "users/" || path == "nodes") {
				if w.Code != 404 {
					t.Errorf("mirror served %q", path)
				}
			} else if w.Code != 200 || w.Body.String() != "admin" || !strings.Contains(w.Header().Get("Content-Security-Policy"), "frame-ancestors 'none'") {
				t.Errorf("%s %q: %d", role, path, w.Code)
			}
		}
	}
	for _, path := range []string{"missing", "assets/../index.html", "assets/app.js.map"} {
		fetch(t, s, "GET", "/admin/"+path, nil, 404)
	}
}

func TestAdminRequestBoundary(t *testing.T) {
	s := &Server{}
	const url = "https://admin.example.org/admin/api/login"
	for i, tc := range []struct {
		target, header, origin, body string
		status                       int
	}{
		{url, "", "", "{}", 403}, {url, "1", "https://other.example.org", "{}", 403},
		{"http://admin.example.org/admin/api/login", "1", "", "{}", 403},
		{url, "1", "", "{}{}", 400}, {url, "1", "", "null", 400}, {url, "1", "", strings.Repeat(" ", 16<<10) + "{}", 400},
		{url + "?id=x", "1", "", "{}", 400}, {url, "1", "", "{}", 503},
	} {
		r := httptest.NewRequest("POST", tc.target, strings.NewReader(tc.body))
		r.Header.Set("Content-Type", "application/json")
		r.Header.Set("X-BSB-Admin", tc.header)
		r.Header.Set("Origin", tc.origin)
		w := httptest.NewRecorder()
		s.ServeHTTP(w, r)
		if w.Code != tc.status || w.Header().Get("Access-Control-Allow-Origin") != "" || !strings.Contains(w.Header().Get("Cache-Control"), "no-store") {
			t.Errorf("case %d: %d", i, w.Code)
		}
	}
	s.C.AdminUserID = sha("admin")
	adminCall(t, s, "session", nil, nil, 503)
}

func adminRequest(path string, body M, cookie *http.Cookie) *http.Request {
	method := "GET"
	if body != nil {
		method = "POST"
	}
	const origin = "https://admin.example.org"
	r := httptest.NewRequest(method, origin+"/admin/api/"+path, bytes.NewReader(encode(body)))
	r.Header.Set("Content-Type", "application/json")
	r.Header.Set("Origin", origin)
	r.Header.Set("X-BSB-Admin", "1")
	if cookie != nil {
		r.AddCookie(cookie)
	}
	return r
}

func adminCall(t *testing.T, s *Server, path string, body M, cookie *http.Cookie, want int) *httptest.ResponseRecorder {
	t.Helper()
	r := adminRequest(path, body, cookie)
	w := httptest.NewRecorder()
	s.ServeHTTP(w, r)
	if w.Code != want {
		t.Fatalf("%s %s: got HTTP %d, expected %d", r.Method, path, w.Code, want)
	}
	return w
}

func adminGrantCookie(t *testing.T, w *httptest.ResponseRecorder, name string, lifetime time.Duration) *http.Cookie {
	t.Helper()
	for _, c := range w.Result().Cookies() {
		if c.Name == name && c.HttpOnly && c.Secure && c.SameSite == http.SameSiteStrictMode && c.Path == "/admin/" && c.MaxAge == int(lifetime.Seconds()) && len(c.Value) == 43 {
			return c
		}
	}
	t.Fatalf("missing or invalid %s cookie", name)
	return nil
}

func TestAdminLogin(t *testing.T) {
	s := redisFixture(t)
	raw, digest := NewAdminID()
	s.C.AdminUserID = digest
	id := M{"adminUserID": raw}
	pw := M{"password": adminSecret()}
	call := func(path string, body M, cookie *http.Cookie, code int) *httptest.ResponseRecorder {
		t.Helper()
		return adminCall(t, s, path, body, cookie, code)
	}
	if parsed[M](t, call("session", nil, nil, 200).Body.String())["setup"] != true {
		t.Fatal("expected initial setup")
	}
	call("overview", nil, nil, 401)
	call("verify", M{"adminUserID": digest}, nil, 401)
	call("setup", pw, nil, 401)
	first := adminGrantCookie(t, call("verify", id, nil, 200), "bsb_primary_setup", setupLifetime)
	second := adminGrantCookie(t, call("verify", id, nil, 200), "bsb_primary_setup", setupLifetime)
	call("setup", M{"password": "short"}, first, 400)
	session := adminGrantCookie(t, call("setup", pw, first, 200), "bsb_primary_session", adminLifetime)
	call("setup", pw, first, 401)
	call("setup", M{"password": adminSecret()}, second, 409)
	call("verify", id, nil, 409)
	if parsed[M](t, call("session", nil, nil, 200).Body.String())["setup"] != false {
		t.Fatal("setup remained open")
	}
	for _, route := range []string{"overview", "videos", "users", "nodes"} {
		call(route, nil, session, 200)
	}
	call("sync", M{}, session, 403)
	a := (&request{Server: s}).adminIdentity()
	key := a.prefix + "session:" + sha(session.Value)
	if ttl, err := s.redis.TTL(s.ctx, key).Result(); err != nil || ttl <= 0 || ttl > adminLifetime {
		t.Fatal("invalid Redis session lifetime")
	}
	call("logout", M{}, session, 200)
	call("overview", nil, session, 401)
	call("login", M{"adminUserID": digest, "password": pw["password"]}, nil, 401)
	call("login", M{"adminUserID": raw, "password": adminSecret()}, nil, 401)
	login := M{"adminUserID": raw, "password": pw["password"]}
	session = adminGrantCookie(t, call("login", login, nil, 200), "bsb_primary_session", adminLifetime)
	call("overview", nil, session, 200)
	if err := s.redis.Del(s.ctx, a.prefix+"session:"+sha(session.Value)).Err(); err != nil {
		t.Fatal(err)
	}
	call("overview", nil, session, 401)
	for range 3 {
		call("login", M{}, nil, 401)
	}
	call("login", M{}, nil, 429)
}

func TestAdminSessionActivity(t *testing.T) {
	s := redisFixture(t)
	raw, digest := NewAdminID()
	s.C.AdminUserID = digest
	grant := adminGrantCookie(t, adminCall(t, s, "verify", M{"adminUserID": raw}, nil, 200), "bsb_primary_setup", 5*time.Minute)
	before := time.Now()
	cookie := adminGrantCookie(t, adminCall(t, s, "setup", M{"password": adminSecret()}, grant, 200), "bsb_primary_session", 48*time.Hour)
	a := (&request{Server: s}).adminIdentity()
	key := a.prefix + "session:" + sha(cookie.Value)
	value, err := s.redis.Get(s.ctx, key).Result()
	if err != nil {
		t.Fatal(err)
	}
	deadline, next, found := strings.Cut(value, ":")
	issued := time.UnixMilli(sequence(deadline)).Add(-30 * 24 * time.Hour)
	if !found || issued.UnixMilli() < before.UnixMilli() || issued.After(time.Now()) || sequence(next) != issued.Add(time.Hour).UnixMilli() {
		t.Fatal("incorrect absolute deadline or renewal interval")
	}
	reset := func(value string, ttl time.Duration) {
		t.Helper()
		if err := s.redis.Set(s.ctx, key, value, ttl).Err(); err != nil {
			t.Fatal(err)
		}
	}
	checkTTL := func(want time.Duration) {
		t.Helper()
		ttl, err := s.redis.PTTL(s.ctx, key).Result()
		if err != nil || ttl <= want-5*time.Second || ttl > want+time.Second {
			t.Fatalf("expected TTL near %v, got %v (%v)", want, ttl, err)
		}
	}
	activity := func(code int) *httptest.ResponseRecorder {
		t.Helper()
		return adminCall(t, s, "activity", M{}, cookie, code)
	}
	noRenew := func(w *httptest.ResponseRecorder) {
		t.Helper()
		if w.Header().Get("Set-Cookie") != "" {
			t.Fatal("unexpected session cookie update")
		}
	}
	checkTTL(48 * time.Hour)
	noRenew(activity(200))
	adminCall(t, s, "activity", M{}, nil, 401)
	adminCall(t, s, "activity", M{}, grant, 401)
	// Simulate a session due for renewal. Passive status checks must not extend it.
	reset(deadline+":0", time.Minute)
	for _, path := range []string{"session", "overview", "nodes", "backups", "videos"} {
		noRenew(adminCall(t, s, path, nil, cookie, 200))
	}
	checkTTL(time.Minute)
	// Several tabs may send the first eligible activity at the same time.
	responses := make(chan *httptest.ResponseRecorder, 8)
	for range cap(responses) {
		go func() {
			w := httptest.NewRecorder()
			s.ServeHTTP(w, adminRequest("activity", M{}, cookie))
			responses <- w
		}()
	}
	var w *httptest.ResponseRecorder
	for range cap(responses) {
		response := <-responses
		if response.Code != 200 {
			t.Errorf("concurrent activity returned HTTP %d", response.Code)
		}
		if response.Header().Get("Set-Cookie") != "" {
			if w != nil {
				t.Error("concurrent tabs renewed more than once")
			}
			w = response
		}
	}
	if w == nil {
		t.Fatal("eligible activity did not renew the session")
	}
	renewed := adminGrantCookie(t, w, cookie.Name, 48*time.Hour)
	if renewed.Value != cookie.Value || num(parsed[M](t, w.Body.String())["retryAfterMs"]) != 3600000 {
		t.Fatal("renewal changed the token or returned the wrong retry interval")
	}
	checkTTL(48 * time.Hour)
	noRenew(activity(200))
	if v := s.redis.Get(s.ctx, key).Val(); !strings.HasPrefix(v, deadline+":") {
		t.Fatal("renewal moved the absolute deadline")
	}
	// Final renewal is capped by the original login, even with a valid Redis key.
	reset(text(time.Now().Add(2*time.Hour).UnixMilli())+":0", time.Minute)
	cookies := activity(200).Result().Cookies()
	if len(cookies) != 1 || cookies[0].MaxAge < 7195 || cookies[0].MaxAge > 7200 {
		t.Fatal("cookie not capped at absolute deadline")
	}
	checkTTL(2 * time.Hour)
	noRenew(activity(200))
	for _, invalid := range []string{"1000:0", deadline + ":invalid", deadline + ":" + deadline + "0"} {
		reset(invalid, time.Minute)
		noRenew(activity(401))
		adminCall(t, s, "overview", nil, cookie, 401)
		if parsed[M](t, adminCall(t, s, "session", nil, cookie, 200).Body.String())["authenticated"] != false {
			t.Fatal("accepted an expired or malformed session")
		}
	}
	reset("1", time.Minute)
	adminCall(t, s, "overview", nil, cookie, 200)
	noRenew(activity(200))
	checkTTL(time.Minute)
	adminCall(t, s, "logout", M{}, cookie, 200)
	noRenew(activity(401))
	if s.redis.Exists(s.ctx, key).Val() != 0 {
		t.Fatal("revoked session was recreated")
	}
}

func TestAdminMirror(t *testing.T) {
	primary := redisFixture(t)
	control := &Server{C: primary.C, db: primary.db, redis: primary.redis, started: primary.started}
	control.C.Mode = "mirror"
	raw, digest := NewAdminID()
	control.C.Mirror.AdminUserID = digest
	control.C.Mirror.Token = adminSecret()
	m := &mirrorService{s: control, syncNow: make(chan struct{}, 1), water: "9007199254740999"}
	control.mirror = m
	store(primary.ctx, primary.db, "replica", M{"cursor": "9007199254740993", "epoch": uuid()})
	m.downloadSize.Store(100)
	_, _ = (snapshotProgress{m}).Write(make([]byte, 47))
	grant := adminGrantCookie(t, adminCall(t, control, "verify", M{"adminUserID": raw}, nil, 200), "bsb_mirror_setup", setupLifetime)
	cookie := adminGrantCookie(t, adminCall(t, control, "setup", M{"password": adminSecret()}, grant, 200), "bsb_mirror_session", adminLifetime)
	w := adminCall(t, control, "overview", nil, cookie, 200)
	data := parsed[M](t, w.Body.String())
	if data["cursor"] != "9007199254740993" || data["highWater"] != m.water || num(data["downloaded"]) != 47 || data["role"] != "mirror" || strings.Contains(w.Body.String(), control.C.Mirror.Token) {
		t.Fatal("incorrect mirror overview")
	}
	adminCall(t, control, "videos", nil, cookie, 503)
	adminCall(t, control, "sync", M{}, cookie, 200)
	if len(m.syncNow) != 1 {
		t.Fatal("sync request not queued")
	}
	m.ready.Store(true)
	adminCall(t, control, "videos", nil, cookie, 200)
	for _, path := range []string{"users", "nodes", "backups"} {
		adminCall(t, control, path, nil, cookie, 403)
	}
	for _, path := range []string{"user", "node", "segment", "backup"} {
		adminCall(t, control, path, M{}, cookie, 403)
	}
	a := (&request{Server: control}).adminIdentity()
	key := a.prefix + "session:" + sha(cookie.Value)
	if err := primary.redis.Set(primary.ctx, key, text(time.Now().Add(adminMaxLifetime).UnixMilli())+":0", time.Minute).Err(); err != nil {
		t.Fatal(err)
	}
	adminGrantCookie(t, adminCall(t, control, "activity", M{}, cookie, 200), cookie.Name, 48*time.Hour)
	primary.C.AdminUserID = digest
	cookie.Name = "bsb_primary_session"
	adminCall(t, primary, "activity", M{}, cookie, 401)
	adminCall(t, primary, "users", nil, cookie, 401)
}

func TestTrustedProxyHeaders(t *testing.T) {
	t.Chdir(t.TempDir())
	t.Setenv("trustedProxies", `["192.0.2.0/24"]`)
	c, err := Load("")
	if err != nil {
		t.Fatal(err)
	}
	c.trustedProxyPrefixes, err = parseTrustedProxies(c.TrustedProxies)
	if err != nil {
		t.Fatal(err)
	}
	s := Server{C: c}
	r := httptest.NewRequest("GET", "http://example.org/", nil)
	r.Header.Add("X-Forwarded-For", "203.0.113.2")
	r.Header.Add("X-Forwarded-For", "198.51.100.1, 192.0.2.3")
	r.Header.Set("X-Forwarded-Proto", "https")
	r.RemoteAddr = "192.0.2.4:80"
	if s.clientIP(r) != "198.51.100.1" || !s.adminHTTPS(r) {
		t.Fatal("trusted chain")
	}
	r.RemoteAddr = "203.0.113.4:80"
	if s.clientIP(r) != "203.0.113.4" || s.adminHTTPS(r) {
		t.Fatal("untrusted peer")
	}
}

func TestWebResponseBytes(t *testing.T) {
	t.Chdir(t.TempDir())
	if err := os.MkdirAll("web/dist/assets", 0755); err != nil {
		t.Fatal(err)
	}
	const html = "<!doctype html><title>test</title>"
	for path, body := range map[string]string{"index.html": html, "assets/app-deadbeef.js": "export {}"} {
		if err := os.WriteFile("web/dist/"+path, []byte(body), 0644); err != nil {
			t.Fatal(err)
		}
	}
	s := &Server{}
	for _, path := range []string{"/", "/rank", "/community", "/install", "/rank?sort=views", "/community/", "/assets/app-deadbeef.js"} {
		body, policy := html, "no-cache"
		if strings.HasPrefix(path, "/assets/") {
			body, policy = "export {}", "public, max-age=31536000, immutable"
		}
		w := call(s, "GET", path, nil)
		if w.Code != 200 || w.Body.String() != body || w.Header().Get("Cache-Control") != policy {
			t.Errorf("unexpected response for %s: %d %v", path, w.Code, w.Header())
		}
	}
}
