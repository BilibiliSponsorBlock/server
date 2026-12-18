package server

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestAdminSessionManagement(t *testing.T) {
	s := redisFixture(t)
	raw, digest := NewAdminID()
	s.C.AdminUserID = digest
	a := (&request{Server: s}).adminIdentity()
	pw := adminSecret()
	grant := adminGrantCookie(t, adminCall(t, s, "verify", M{"adminUserID": raw}, nil, 200), a.cookie("setup"), setupLifetime)
	current := adminGrantCookie(t, adminCall(t, s, "setup", M{"password": pw}, grant, 200), a.cookie("session"), adminLifetime)
	login := func(old *http.Cookie) *http.Cookie {
		t.Helper()
		r := adminRequest("login", M{"adminUserID": raw, "password": pw}, old)
		r.Header.Set("User-Agent", "Mozilla/5.0 (Windows NT 10.0) Chrome/124.0 Safari/537.36 Edg/124.0 extra-private-data")
		r.Header.Set("X-Forwarded-For", "192.0.2.36")
		w := httptest.NewRecorder()
		s.ServeHTTP(w, r)
		return adminGrantCookie(t, w, a.cookie("session"), adminLifetime)
	}
	key := func(c *http.Cookie) string { return a.prefix + "session:" + sha(c.Value) }
	other := login(nil)
	old := &http.Cookie{Name: current.Name, Value: adminSecret()}
	if err := s.redis.Set(s.ctx, key(old), "1", time.Hour).Err(); err != nil {
		t.Fatal(err)
	}
	list := func(c *http.Cookie, want int) []adminSessionInfo {
		t.Helper()
		w := adminCall(t, s, "sessions", nil, c, 200)
		body := w.Body.String()
		if w.Header().Get("Set-Cookie") != "" {
			t.Fatal("listing renewed a session")
		}
		for _, secret := range []string{current.Value, other.Value, old.Value, sha(current.Value), sha(other.Value), a.prefix, raw, pw, "192.0.2.36", "extra-private-data"} {
			if strings.Contains(body, secret) {
				t.Fatal("private session information returned")
			}
		}
		items := parsed[struct{ Items []adminSessionInfo }](t, body).Items
		if len(items) != want || !items[0].Current || items[0].ID != sha(key(c)) {
			t.Fatalf("expected current session first and %d items, got %d", want, len(items))
		}
		return items
	}
	adminCall(t, s, "sessions", nil, nil, 401)
	adminCall(t, s, "sessions/revoke", M{"others": true}, grant, 401)
	items := list(current, 3)
	if items[1].Device != "Edge · Windows" || items[1].Network != "192.0.2.0/24" || items[1].ActivityAt != items[1].CreatedAt || items[1].Deadline-items[1].CreatedAt != adminMaxLifetime.Milliseconds() || items[1].ExpiresAt > items[1].CreatedAt+adminLifetime.Milliseconds()+1000 {
		t.Fatal("incorrect device details or lifetime")
	}
	if items[2].Device != "" || items[2].CreatedAt != 0 || items[2].Deadline != 0 {
		t.Fatal("fabricated old session details")
	}
	// Neither a passive read nor a throttled activity should renew the key.
	if err := s.redis.PExpire(s.ctx, key(other), time.Minute).Err(); err != nil {
		t.Fatal(err)
	}
	if err := s.redis.HSet(s.ctx, key(other)+":info", "activity", 1).Err(); err != nil {
		t.Fatal(err)
	}
	if list(other, 3)[0].ActivityAt != 1 {
		t.Fatal("listing sessions recorded activity")
	}
	adminCall(t, s, "activity", M{}, other, 200)
	updated := list(other, 3)[0]
	if updated.ActivityAt <= 1 || updated.ExpiresAt > time.Now().Add(time.Minute+time.Second).UnixMilli() {
		t.Fatal("throttled activity did not preserve session expiry")
	}
	// A successful renewal must keep the index and device data until the same deadline.
	deadline := time.Now().Add(3 * time.Hour).UnixMilli()
	if err := s.redis.Set(s.ctx, key(other), text(deadline)+":0", time.Minute).Err(); err != nil {
		t.Fatal(err)
	}
	adminCall(t, s, "activity", M{}, other, 200)
	if score, err := s.redis.ZScore(s.ctx, a.prefix+"sessions", key(other)).Result(); err != nil || int64(score) != deadline {
		t.Fatal("renewal did not update the index")
	}
	if ttl, err := s.redis.PTTL(s.ctx, key(other)+":info").Result(); err != nil || ttl < 3*time.Hour-5*time.Second || ttl > 3*time.Hour {
		t.Fatal("metadata lifetime differs from renewed session")
	}
	for _, invalid := range []M{{}, {"id": items[0].ID}, {"id": "*"}, {"id": key(other)}, {"others": false}, {"others": "true"}, {"others": true, "id": items[1].ID}} {
		adminCall(t, s, "sessions/revoke", invalid, current, 400)
	}
	adminCall(t, s, "sessions?node=other", nil, current, 400)
	list(current, 3)
	revoke := func(body M, want int) {
		t.Helper()
		w := adminCall(t, s, "sessions/revoke", body, current, 200)
		if num(parsed[M](t, w.Body.String())["revoked"]) != float64(want) {
			t.Fatal("unexpected number revoked")
		}
	}
	revoke(M{"id": items[1].ID}, 1)
	revoke(M{"id": items[1].ID}, 0)
	adminCall(t, s, "activity", M{}, other, 401)
	adminCall(t, s, "sessions/revoke", M{"others": true}, other, 401)
	adminCall(t, s, "overview", nil, old, 200)
	if s.redis.Exists(s.ctx, key(other), key(other)+":info").Val() != 0 {
		t.Fatal("revoked record survived")
	}
	list(current, 2)
	replacement := login(old)
	adminCall(t, s, "sessions", nil, old, 401)
	another := login(nil)
	list(current, 3)
	// A separately configured mirror sharing Redis cannot list or revoke primary sessions.
	mirror := &Server{C: s.C, db: s.db, redis: s.redis}
	mirror.C.Mode = "mirror"
	mirror.C.Mirror.AdminUserID = digest
	ma := (&request{Server: mirror}).adminIdentity()
	mc := &http.Cookie{Name: ma.cookie("session"), Value: adminSecret()}
	if err := s.redis.Set(s.ctx, ma.prefix+"session:"+sha(mc.Value), "1", time.Hour).Err(); err != nil {
		t.Fatal(err)
	}
	reply := adminCall(t, mirror, "sessions", nil, mc, 200).Body.String()
	if len(parsed[struct{ Items []adminSessionInfo }](t, reply).Items) != 1 {
		t.Fatal("mirror saw foreign session")
	}
	adminCall(t, mirror, "sessions/revoke", M{"id": items[0].ID}, mc, 200)
	adminCall(t, mirror, "sessions/revoke", M{"others": true}, mc, 200)
	list(current, 3)
	revoke(M{"others": true}, 2)
	list(current, 1)
	adminCall(t, s, "activity", M{}, replacement, 401)
	adminCall(t, s, "sessions", nil, another, 401)
	adminCall(t, mirror, "sessions", nil, mc, 200)
	adminCall(t, s, "logout", M{}, current, 200)
	if s.redis.Exists(s.ctx, key(current), key(current)+":info").Val() != 0 {
		t.Fatal("logout left session metadata")
	}
}

func TestAdminSessionNetwork(t *testing.T) {
	for ip, want := range map[string]string{"::ffff:192.0.2.78": "192.0.2.0/24", "2001:db8:1234:5678::1": "2001:db8:1234::/48", "invalid": ""} {
		if adminNetwork(ip) != want {
			t.Error("incorrect network masking")
		}
	}
}
