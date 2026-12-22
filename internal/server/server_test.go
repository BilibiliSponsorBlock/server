package server

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestHash(t *testing.T) {
	if got := hash("testUserId", 5000); got != "4bdfdc9cddf2c7d07a8a87b57bf6d25389fb75d1399674ee0e0938a6a60f4c3b" {
		t.Fatal(got)
	}
	if sha("vid") != "1ff838dc6ca9680d88455341118157d59a055fe6d0e3870f9c002847bebe4663" {
		t.Fatal("wrong video hash")
	}
}
func TestConfiguration(t *testing.T) {
	dir := t.TempDir()
	p := filepath.Join(dir, "test.json")
	t.Setenv("port", "9912")
	t.Setenv("postgres_max", "8")
	if e := os.WriteFile(p, []byte(`{"mode":"development","categories":{"sponsor":{"enabled":false},"custom":{"actions":["full"]}}}`), 0600); e != nil {
		t.Fatal(e)
	}
	c, e := Load(p)
	if e != nil || c.Port != 9912 || c.Postgres.Max != 8 || c.Categories["sponsor"].Enabled || !c.supports("custom", "full") || !c.supports("intro", "skip") {
		t.Fatal(e)
	}
	c.Mode = "mirror"
	if c.Validate() == nil {
		t.Fatal("incomplete mirror accepted")
	}
	c = Defaults()
	if c.Postgres.SSLMode != "disable" || c.PostgresReadOnly.SSLMode != "disable" {
		t.Fatal("default PG TLS")
	}
	t.Setenv("postgres_sslmode", "verify-full")
	t.Setenv("postgresReadOnly_sslmode", "verify-ca")
	tls, err := Load(p)
	if err != nil || tls.Postgres.SSLMode != "verify-full" || tls.PostgresReadOnly.SSLMode != "verify-ca" {
		t.Fatal("explicit PG TLS", err)
	}
	c.Statistics.RollupBatchSize = 0
	if c.Validate() == nil {
		t.Fatal("zero batch")
	}
}
func TestCacheIsolation(t *testing.T) {
	c := newCache(10)
	_, gen := c.get("a")
	c.set("a", []byte("123456"), time.Minute, gen)
	c.set("b", []byte("123456"), time.Minute, gen)
	if b, _ := c.get("a"); b != nil {
		t.Fatal("capacity exceeded")
	}
	c.del("b")
	c.set("b", []byte("old"), time.Minute, gen)
	if b, _ := c.get("b"); b != nil {
		t.Fatal("late fill")
	}
}
func TestProtocol(t *testing.T) {
	n, e := loadNode(t.TempDir())
	if e != nil {
		t.Fatal(e)
	}
	msg := signature("GET", "/api/mirror/changes?epoch=x&cursor=9", "1700000000000", nil)
	if string(msg) != `["GET","/api/mirror/changes?epoch=x&cursor=9","1700000000000",null]` {
		t.Fatal(string(msg))
	}
	sig := ed25519.Sign(n.key, msg)
	if !verify(n.Public, msg, sig) || verify(n.Public, append(msg, 1), sig) {
		t.Fatal("signature mismatch")
	}
	if string(encode(versions())) != `{"public":"50","private":"24"}` {
		t.Fatal("schema key order")
	}
	for _, a := range []string{"127.0.0.1:443", "[::1]:443", "10.0.0.1:443", "169.254.169.254:443"} {
		if _, e := publicDial(context.Background(), "tcp", a); e == nil {
			t.Fatal(a)
		}
	}
}
func TestVersions(t *testing.T) {
	for _, v := range []string{"1", "1.0.1", "0.0.0.65535"} {
		if version(v) == nil {
			t.Fatal(v)
		}
	}
	for _, v := range []string{"v1", "1.0.0.0.0", "01", "65536", "2.3 "} {
		if version(v) != nil {
			t.Fatal(v)
		}
	}
}
func synthetic() preview {
	v := preview{Duration: 120, URLs: []string{"https://a.hdslb.com/preview.jpg"}}
	for i := range 60 {
		px := make([]byte, 432)
		rand.Read(px)
		v.Frames = append(v.Frames, frame{float64(i * 2), px})
	}
	return v
}
func TestPreviewBoundaries(t *testing.T) {
	a := synthetic()
	b := a
	b.URLs = []string{"https://b.hdslb.com/preview.jpg"}
	segments := []M{{"UUID": "a", "startTime": 20, "endTime": 60, "actionType": "skip", "category": "sponsor"}}
	good, e := verifyPreview(a, b, segments)
	if !good["a"] {
		t.Fatal(e["globalReason"])
	}
	if same, _ := verifyPreview(a, a, segments); len(same) != 0 {
		t.Fatal("identical source")
	}
	d := synthetic()
	d.URLs = b.URLs
	if match, _ := verifyPreview(a, d, segments); len(match) != 0 {
		t.Fatal("different video accepted")
	}
	b.Duration = 140
	if duration, _ := verifyPreview(a, b, segments); len(duration) != 0 {
		t.Fatal("duration mismatch")
	}
}
func redisFixture(t *testing.T) *Server {
	c := testConfig(t)
	c.Postgres.DB += "_" + sha(uuid())[:7]
	c.Redis.Enabled = true
	c.Redis.Database = 9
	c.CIDReplacement.CacheDirectory = t.TempDir()
	s, e := New(c)
	if e != nil {
		t.Fatal(e)
	}
	t.Cleanup(s.Close)
	return s
}
func TestPrivacyAndInvalidation(t *testing.T) {
	s := redisFixture(t)
	id := "BV" + sha(uuid())[:10]
	owner := hash("owner", 5000)
	key := seed(t, s, id)
	ctx := s.ctx
	exec(ctx, s.db, `UPDATE "sponsorTimes" SET "shadowHidden"=1 WHERE "UUID"=$1`, key)
	exec(ctx, s.db, `INSERT INTO private."sponsorTimes" ("videoID",cid,"hashedIP","timeSubmitted",service) SELECT "videoID",cid,$1,"timeSubmitted",service FROM "sponsorTimes" WHERE "UUID"=$2`, hash("127.0.0.1"+s.C.GlobalSalt, 5000), key)
	route := "/api/skipSegments?videoID=" + id
	r := call(s, "GET", route, nil)
	if !strings.Contains(r.Body.String(), key) || r.Header().Get("Cache-Control") != "no-store" || r.Header().Get("ETag") != "" {
		t.Fatal(r)
	}
	exec(ctx, s.db, `UPDATE private."sponsorTimes" SET "hashedIP"='other' WHERE "videoID"=$1`, id)
	if data := fetch(t, s, "GET", route, nil, 200); data != "[]" {
		t.Fatal(data)
	}
	if q := fetch(t, s, "GET", "/api/videoLabels/"+sha(id)[:4], nil, 200); q != "[]" {
		t.Fatal(q)
	}
	exec(ctx, s.db, `UPDATE "sponsorTimes" SET "shadowHidden"=0,"actionType"='full' WHERE "userID"=$1`, owner)
	s.invalidate(s.videoKeys(id)...)
	r = call(s, "GET", "/api/videoLabels/"+sha(id)[:4], nil)
	if !strings.Contains(r.Body.String(), id) {
		t.Fatal(r.Body.String())
	}
	req := httptest.NewRequest("GET", "/api/videoLabels/"+sha(id)[:4], nil)
	req.Header.Set("If-None-Match", r.Header().Get("ETag"))
	out := httptest.NewRecorder()
	s.ServeHTTP(out, req)
	if out.Code != 304 {
		t.Fatal(out.Code)
	}
	if s.redis.Ping(ctx).Err() != nil {
		t.Fatal("redis")
	}
}
func TestMidnightRollback(t *testing.T) {
	s := fixture(t)
	key := seed(t, s, "midnight")
	mid := midnight("2026-01-01")
	ctx := s.ctx
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	writeViews(ctx, tx, []report{{id: key, at: mid - 1}, {id: key, at: mid}, {id: key, at: mid + 100}}, 600)
	if err = tx.Commit(); err != nil {
		t.Fatal(err)
	}
	data := rows(ctx, s.db, "SELECT stat_date::text,skip_count FROM private.segment_daily_stats ORDER BY stat_date")
	if len(data) != 2 || num(data[0]["skip_count"]) != 1 || num(data[1]["skip_count"]) != 2 {
		t.Fatal(data)
	}
	exec(ctx, s.db, `ALTER TABLE private.segment_daily_stats ADD CONSTRAINT fail_write CHECK (skip_count < 1) NOT VALID`)
	fetch(t, s, "POST", "/api/viewedVideoSponsorTime", M{"UUID": key}, 500)
	if num(one(ctx, s.db, `SELECT views FROM "sponsorTimes" WHERE "UUID"=$1`, key)["views"]) != 3 {
		t.Fatal("lost rollback")
	}
}

type roundTrip func(*http.Request) (*http.Response, error)

func (f roundTrip) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }
func jsonReply(v any) *http.Response {
	w := httptest.NewRecorder()
	w.Write(encode(v))
	return w.Result()
}
func TestExternalAdapters(t *testing.T) {
	s := fixture(t)
	s.C.Ota.Enabled = true
	video := "BV1xx411c7mD"
	orig := http.DefaultTransport
	segment := M{"segment": []float64{1, 3}, "category": "sponsor", "UUID": "sample", "videoDuration": 120, "votes": 1, "actionType": "skip"}
	blob := []byte(`{"schemaVersion":1,"data":{"message":"example"}}`)
	s.client.Transport = roundTrip(func(r *http.Request) (*http.Response, error) {
		switch r.URL.Hostname() {
		case "127.0.0.1":
			return orig.RoundTrip(r)
		case "sponsor.ajay.app":
			return jsonReply([]M{segment}), nil
		case "api.github.com":
			if strings.Contains(r.URL.Path, "blobs") {
				return jsonReply(M{"encoding": "base64", "content": base64.StdEncoding.EncodeToString(blob)}), nil
			}
			f := M{"path": "ota", "type": "tree", "mode": "040000", "sha": strings.Repeat("a", 40)}
			if !strings.HasSuffix(r.URL.Path, "master") {
				f = M{"path": "config.json", "type": "blob", "mode": "100644", "sha": strings.Repeat("b", 40), "size": len(blob)}
			}
			return jsonReply(M{"tree": []M{f}, "truncated": false}), nil
		}
		return nil, errors.New("unexpected upstream")
	})
	data := fetch(t, s, "GET", "/api/ota", nil, 200)
	if !strings.Contains(data, "example") {
		t.Fatal(data)
	}
	params := M{"userID": "owner", "bvID": video, "ytbID": "abcdefghijk", "biliDuration": 120}
	r := parsed[M](t, fetch(t, s, "POST", "/api/portVideo", params, 200))
	fetch(t, s, "GET", "/api/portVideo?videoID="+video, nil, 200)
	fetch(t, s, "POST", "/api/updatePortedSegments", M{"videoID": video, "UUID": r["UUID"]}, 200)
	params["UUID"] = r["UUID"]
	params["type"] = 0
	fetch(t, s, "POST", "/api/votePort", params, 200)
	fetch(t, s, "GET", "/api/portVideo?videoID="+video, nil, 404)
}

func TestBatchSegmentVisibility(t *testing.T) {
	s := fixture(t)
	id := "BV1234567890"
	ip := hash("127.0.0.1"+s.C.GlobalSalt, 5000)
	for i := range 3 {
		key := seed(t, s, id+text(i))
		exec(s.ctx, s.db, `UPDATE public."sponsorTimes" SET "videoID"=$1,"hashedVideoID"=$2,"shadowHidden"=1,"timeSubmitted"=$3,"startTime"=$4,"endTime"=$5 WHERE "UUID"=$6`, id, sha(id), 100+i, 10*i, 10*i+5, key)
		if i < 2 {
			exec(s.ctx, s.db, `INSERT INTO private."sponsorTimes" ("videoID",cid,"hashedIP","timeSubmitted",service) VALUES($1,$2,$3,$4,'YouTube')`, id, []string{"1", ""}[i], ip, 100+i)
		}
	}
	r := call(s, "GET", "/api/skipSegments?videoID="+id, nil)
	if r.Code != 200 || r.Header().Get("Cache-Control") != "no-store" || len(parsed[[]M](t, r.Body.String())) != 2 {
		t.Fatal(r)
	}
}

func TestCIDProxyReuse(t *testing.T) {
	a, b := &Server{client: &http.Client{}}, &Server{client: &http.Client{}}
	const proxy = "http://127.0.0.1:9876"
	first, err := a.cidProxyClient(proxy)
	if err != nil {
		t.Fatal(err)
	}
	again, _ := a.cidProxyClient(proxy)
	other, _ := b.cidProxyClient(proxy)
	if first != again || first == other {
		t.Fatal("proxy clients must be scoped to one server")
	}
}

func TestOTAStaleWhileRefreshing(t *testing.T) {
	started, release := make(chan struct{}), make(chan struct{})
	s := &Server{ctx: t.Context(), client: &http.Client{Transport: roundTrip(func(r *http.Request) (*http.Response, error) {
		close(started)
		<-release
		return nil, io.ErrUnexpectedEOF
	})}}
	s.ota.data = []byte("cached")
	defer s.wg.Wait()
	defer close(release)
	if string(s.ota.get(s)) != "cached" {
		t.Fatal("lost stale data")
	}
	select {
	case <-started:
	case <-time.After(2 * time.Second):
		t.Fatal("refresh did not start")
	}
	if string(s.ota.get(s)) != "cached" {
		t.Fatal("stale data unavailable during refresh")
	}
}
