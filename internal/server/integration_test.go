package server

import (
	"bytes"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestCIDReport(t *testing.T) {
	s := redisFixture(t)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/x/player/pagelist" {
			t.Error(r.URL.Path)
			w.WriteHeader(404)
			return
		}
		fmt.Fprint(w, `{"code":0,"data":[{"cid":2,"page":1,"part":"test","duration":120}]}`)
	}))
	t.Cleanup(upstream.Close)
	s.C.BilibiliAPIURL = upstream.URL
	id := "BV" + sha(uuid())[:10]
	token := uuid()
	exec(s.ctx, s.db, `INSERT INTO public."vipUsers" VALUES($1)`, hash(token, 5000))
	key := seed(t, s, id)
	exec(s.ctx, s.db, `UPDATE public."sponsorTimes" SET "startTime"=20,"endTime"=60 WHERE "UUID"=$1`, key)
	exec(s.ctx, s.db, `INSERT INTO private."sponsorTimes" ("videoID",cid,"hashedIP","timeSubmitted",service) SELECT "videoID",cid,$1,"timeSubmitted",service FROM public."sponsorTimes" WHERE "UUID"=$2`, sha("fixture"), key)
	const endpoint = "/api/cidReplacement"
	body := M{"videoID": id, "oldCid": "1", "newCid": "2", "userID": token}
	// Repeated runs share an isolated Redis instance. Give each fixture a
	// unique documentation address so the real hourly limiter stays enabled.
	s.C.Mode = "development"
	suffix := sha(token)
	remote := "[2001:db8::" + suffix[:4] + ":" + suffix[4:8] + "]:1234"
	post := func(b M, code int) string {
		t.Helper()
		r := httptest.NewRequest("POST", endpoint, bytes.NewReader(encode(b)))
		r.RemoteAddr = remote
		r.Header.Set("Content-Type", "application/json")
		w := httptest.NewRecorder()
		s.ServeHTTP(w, r)
		if w.Code != code {
			t.Fatalf("POST %d expected %d: %.300s", w.Code, code, w.Body.String())
		}
		return w.Body.String()
	}
	get := func(code int) M {
		r := httptest.NewRequest("GET", endpoint+"?videoID="+id+"&oldCid=1&newCid=2", nil)
		r.Header.Set("Authorization", "Bearer "+token)
		w := httptest.NewRecorder()
		s.ServeHTTP(w, r)
		if w.Code != code || w.Header().Get("Cache-Control") != "no-store" {
			t.Fatalf("GET %d %s", w.Code, w.Body.String())
		}
		return parsed[M](t, w.Body.String())
	}
	post(M{}, 403)
	get(404)
	post(body, 422)
	q := request{Server: s, d: s.db, ctx: s.ctx}
	q.saveVideo(videoDetail{ID: id, Pages: []videoPage{{"1", 1, "test", 120}}})
	a := synthetic()
	b := a
	b.URLs = []string{"https://b.hdslb.com/preview.jpg"}
	s.savePreview("preview:"+id+":1", a)
	s.savePreview("preview:"+id+":2", b)
	migrated := parsed[M](t, post(body, 200))
	if migrated["status"] != "migrated" || migrated["migrationId"] == nil {
		t.Fatal(migrated["reason"])
	}
	for _, v := range []M{get(200), parsed[M](t, post(body, 200))} {
		if v["migrationId"] != migrated["migrationId"] {
			t.Fatal("replayed migration")
		}
	}
	for _, schema := range []string{"public", "private"} {
		rows := q.all(`SELECT cid FROM `+schema+`."sponsorTimes" WHERE "videoID"=$1`, id)
		if len(rows) != 1 || rows[0]["cid"] != "2" {
			t.Fatal(schema, rows)
		}
	}
}

func TestRedisRanking(t *testing.T) {
	s := redisFixture(t)
	s.C.Mode = "production"
	s.C.ContributionStats.Enabled = true
	s.C.ContributionStats.CollectionStartedAt = time.Now().Add(-time.Hour).Format(time.RFC3339Nano)
	if err := s.configureStats(); err != nil {
		t.Fatal(err)
	}
	for i, user := range []string{"c", "a", "b"} {
		key := seed(t, s, uuid())
		exec(s.ctx, s.db, `UPDATE public."sponsorTimes" SET "userID"=$1,views=$2 WHERE "UUID"=$3`, strings.Repeat(user, 64), []int{2, 1, 2}[i], key)
	}
	now := time.Now().UnixMilli()
	for range 15 {
		more, err := s.rollup(s.ctx, now)
		if err != nil {
			t.Fatal(err)
		}
		if !more {
			break
		}
	}
	q := request{Server: s, now: now, ctx: s.ctx}
	params := map[string]string{"sort": "skips", "category": "sponsor", "limit": "1"}
	key := q.rankKey(params)
	for i, want := range []string{"b", "c", "a"} {
		params["page"] = text(i + 1)
		v := q.redisRanking(params)
		if i == 0 {
			v = parsed[M](t, fetch(t, s, "GET", "/api/leaderboard?sort=skips&category=sponsor&limit=1", nil, 200))
			if s.redis.ZCard(s.ctx, key).Val() != 3 || s.redis.TTL(s.ctx, key).Val() <= 0 {
				t.Fatal("sorted set missing or not expiring")
			}
		} else if v == nil {
			t.Fatal("Redis page missing")
		}
		type rankingPage struct {
			Rows       []M
			Pagination struct{ Total int }
		}
		page := parsed[rankingPage](t, string(encode(v)))
		if page.Pagination.Total != 3 || len(page.Rows) != 1 || page.Rows[0]["publicUserID"] != strings.Repeat(want, 64) || num(page.Rows[0]["rank"]) != float64(i+1) {
			t.Fatal(page)
		}
	}
}

func TestSampleUser(t *testing.T) {
	seen := make(chan string, 4)
	receiver := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seen <- r.Method + " " + r.URL.RequestURI()
		w.WriteHeader(http.StatusNoContent)
	}))
	t.Cleanup(receiver.Close)
	c := testConfig(t)
	c.Postgres.DB += "_counter"
	c.UserCounterURL = receiver.URL + "/counter/"
	c.UserCounterRatio = 1
	s, err := New(c)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	fetch(t, s, "OPTIONS", "/api/status", nil, 204)
	fetch(t, s, "GET", "/api/status", nil, 200)
	select {
	case v := <-seen:
		if v != "POST /counter/api/v1/addIP?hashedIP="+sha("127.0.0.1"+c.GlobalSalt) {
			t.Fatal("unexpected counter payload")
		}
	case <-time.After(3 * time.Second):
		t.Fatal("missing sample")
	}
	select {
	case <-seen:
		t.Fatal("extra sample")
	case <-time.After(50 * time.Millisecond):
	}
}

func TestLargeRankingPages(t *testing.T) {
	s := fixture(t)
	q := request{Server: s, ctx: s.ctx, d: s.db, now: time.Now().UnixMilli()}
	q.exec(`INSERT INTO private.contributor_totals(user_id,category,submissions,skips,saved_ms)
        SELECT lpad(to_hex(i),64,'0'),category,i,1000-i,i%2 FROM generate_series(1,510) i CROSS JOIN (VALUES('sponsor'),('intro')) c(category)`)
	check := func(sort, category string, page, expected int) {
		t.Helper()
		v := q.rankPage(map[string]string{"page": text(page), "sort": sort, "category": category, "limit": "10"})
		rows := v["rows"].([]M)
		if v["pagination"].(M)["total"] != 510 {
			t.Fatal(v["pagination"])
		}
		if expected == 0 {
			if len(rows) != 0 {
				t.Fatal("non-empty page")
			}
			return
		}
		factor := 1
		if category == "" {
			factor = 2
		}
		if len(rows) != 10 || rows[0]["publicUserID"] != fmt.Sprintf("%064x", expected) || rows[0]["rank"] != (page-1)*10+1 || num(rows[0]["submissions"]) != float64(expected*factor) || rows[0]["total"] != nil {
			t.Fatal(rows)
		}
	}
	check("submissions", "", 1, 510)
	check("skips", "sponsor", 2, 11)
	check("saved", "", 2, 21)
	check("skips", "", 52, 0)
}
