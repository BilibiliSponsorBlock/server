package server

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"
)

func fixture(t *testing.T) *Server {
	t.Helper()
	c := testConfig(t)
	c.Redis.Enabled = false
	c.Postgres.DB += "_" + sha(t.Name() + uuid())[:10]
	c.Statistics.FlushIntervalMs = 5
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprint(w, `{"code":0,"data":{"owner":{"mid":321,"name":"owner"},"title":"example","pubdate":120,"pages":[{"cid":1,"page":1,"duration":120,"part":"a"}]}}`)
	}))
	t.Cleanup(up.Close)
	c.BilibiliAPIURL = up.URL
	s, e := New(c)
	if e != nil {
		t.Fatal(e)
	}
	t.Cleanup(s.Close)
	return s
}
func call(s *Server, method, target string, b any) *httptest.ResponseRecorder {
	var data []byte
	if b != nil {
		data = encode(b)
	}
	req := httptest.NewRequest(method, target, bytes.NewReader(data))
	req.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	s.ServeHTTP(w, req)
	return w
}
func fetch(t *testing.T, s *Server, method, target string, b any, code int) string {
	t.Helper()
	w := call(s, method, target, b)
	if w.Code != code {
		t.Fatalf("%s %s: got %d expected %d: %.500s", method, target, w.Code, code, w.Body.String())
	}
	return w.Body.String()
}
func parsed[T any](t *testing.T, v string) T {
	t.Helper()
	var x T
	if e := json.Unmarshal([]byte(v), &x); e != nil {
		t.Fatalf("%v: %.400s", e, v)
	}
	return x
}
func seed(t *testing.T, s *Server, id string) string {
	t.Helper()
	key := sha(id) + "7"
	_, e := s.db.Exec(`INSERT INTO "sponsorTimes"("videoID",cid,"startTime","endTime",votes,locked,"UUID","userID","timeSubmitted",views,category,"actionType",service,"videoDuration",reputation,"shadowHidden","hashedVideoID",hidden) VALUES($1,'1',1,5,1,0,$2,$3,$4,0,'sponsor','skip','YouTube',120,0,0,$5,0)`, id, key, hash("owner", 5000), time.Now().UnixMilli()-100, sha(id))
	if e != nil {
		t.Fatal(e)
	}
	return key
}
func TestNativeRead(t *testing.T) {
	s := fixture(t)
	id := "BV1234567890"
	key := seed(t, s, id)
	direct := fetch(t, s, "GET", "/api/skipSegments?videoID="+id, nil, 200)
	list := parsed[[]M](t, direct)
	if len(list) != 1 || list[0]["UUID"] != key || list[0]["votes"] != float64(1) {
		t.Fatal(direct)
	}
	data := fetch(t, s, "GET", "/api/skipSegments/"+sha(id)[:4], nil, 200)
	if !strings.Contains(data, key) {
		t.Fatal(data)
	}
	fetch(t, s, "GET", "/api/skipSegments/zzzz", nil, 400)
	for _, route := range []string{"ready", "status", "status/db", "capabilities", "searchSegments?videoID=" + id, "segmentInfo?UUID=" + key, "userInfo?userID=owner", "userStats?userID=owner&fetchCategoryStats=true", "getViewsForUser?userID=owner", "getSavedTimeForUser?userID=owner", "wrapped?userID=owner&year=" + dayOf(time.Now().UnixMilli())[:4], "getUsername?userID=owner", "isUserVIP?userID=owner", "videoLabels?videoID=" + id, "videoLabels/" + sha(id)[:4], "lockCategories/" + sha(id)[:4], "portVideo/abcd"} {
		t.Run(strings.Split(route, "?")[0], func(t *testing.T) { fetch(t, s, "GET", "/api/"+route, nil, 200) })
	}
}
func TestWriteWorkflow(t *testing.T) {
	s := fixture(t)
	id := "BV9000000001"
	u := "trusted-vip"
	exec(s.ctx, s.db, `INSERT INTO "vipUsers" VALUES($1)`, hash(u, 5000))
	if d := fetch(t, s, "GET", "/api/skipSegments?videoID="+id, nil, 200); d != "[]" {
		t.Fatal(d)
	}
	params := M{"videoID": id, "userID": "tester", "cid": "1", "videoDuration": 120, "segments": []M{{"segment": []float64{3, 7}, "category": "sponsor"}}}
	data := fetch(t, s, "POST", "/api/skipSegments", params, 200)
	key := parsed[[]M](t, data)[0]["UUID"]
	fetch(t, s, "POST", "/api/skipSegments", params, 409)
	if d := fetch(t, s, "GET", "/api/skipSegments?videoID="+id, nil, 200); !strings.Contains(d, text(key)) {
		t.Fatal(d)
	}
	fetch(t, s, "POST", "/api/voteOnSponsorTime", M{"userID": u, "UUID": key, "type": 0}, 200)
	if d := fetch(t, s, "GET", "/api/skipSegments?videoID="+id, nil, 200); d != "[]" {
		t.Fatal(d)
	}
	fetch(t, s, "POST", "/api/voteOnSponsorTime", M{"userID": u, "UUID": key, "type": 1}, 200)
	fetch(t, s, "POST", "/api/voteOnSponsorTime", M{"userID": u, "UUID": key, "category": "intro"}, 200)
	body := M{"userID": u, "videoID": id, "categories": []string{"sponsor"}}
	fetch(t, s, "POST", "/api/lockCategories", body, 200)
	fetch(t, s, "GET", "/api/lockCategories?videoID="+id, nil, 200)
	fetch(t, s, "DELETE", "/api/lockCategories", body, 200)
	fetch(t, s, "POST", "/api/purgeAllSegments", M{"userID": "other", "videoID": id}, 403)
	fetch(t, s, "POST", "/api/purgeAllSegments", body, 200)
	fetch(t, s, "POST", "/api/setUsername?userID=tester&username=sample", nil, 200)
	fetch(t, s, "GET", "/api/userID?username=sample", nil, 200)
}
func checkEmptyHistory(t *testing.T, s *Server) {
	t.Helper()
	stats := parsed[struct{ Impact []M }](t, fetch(t, s, "GET", "/api/contributionStats?publicUserID="+hash("owner", 5000), nil, 200))
	if len(stats.Impact) != 90 {
		t.Fatalf("got %d days of impact", len(stats.Impact))
	}
	for _, day := range stats.Impact {
		if day["status"] != "unavailable" || day["skips"] != nil || day["savedMs"] != nil {
			t.Fatalf("unexpected usage for a day without records: %v", day)
		}
	}
}

func TestDefaultStats(t *testing.T) {
	s := fixture(t)
	fetch(t, s, "GET", "/api/communityStats", nil, 200)
	fetch(t, s, "GET", "/api/contributionStats", nil, 400)
	checkEmptyHistory(t, s)
}

func TestViewRollups(t *testing.T) {
	s := fixture(t)
	s.C.Mode = "production"
	if e := s.configureStats(); e != nil {
		t.Fatal(e)
	}
	id := "view-123"
	key := seed(t, s, id)
	var g sync.WaitGroup
	for range 100 {
		g.Add(1)
		go func() {
			defer g.Done()
			w := call(s, "POST", "/api/viewedVideoSponsorTime", M{"UUID": key})
			if w.Code != 200 {
				t.Errorf("%d", w.Code)
			}
		}()
	}
	g.Wait()
	r := one(s.ctx, s.db, `SELECT views,skip_count,saved_ms FROM public."sponsorTimes" s JOIN private.segment_daily_stats d ON s."UUID"=d.segment_uuid WHERE s."UUID"=$1`, key)
	if num(r["views"]) != 100 || num(r["skip_count"]) != 100 || num(r["saved_ms"]) != 400000 {
		t.Fatal(r)
	}
	now := time.Now().UnixMilli()
	roll := func() {
		for range 100 {
			more, e := s.rollup(s.ctx, now)
			if e != nil {
				t.Fatal(e)
			}
			if !more {
				return
			}
		}
		t.Fatal("backfill did not finish")
	}
	roll()
	if !s.C.rolls() {
		t.Fatal("rollup disabled")
	}
	fetch(t, s, "GET", "/api/viewedVideoSponsorTime?UUID="+key, nil, 200)
	now = time.Now().UnixMilli()
	roll()
	if got := one(s.ctx, s.db, `SELECT sum(skips) AS n FROM private.dashboard_category_stats`); num(got["n"]) != 101 {
		t.Fatal(got)
	}
	paths := []string{"overview", "leaderboard?sort=saved", "communityStats", "contributionStats?publicUserID=" + hash("owner", 5000), "contributionStats?fields=calendar&publicUserID=" + hash("owner", 5000)}
	before := map[string]M{}
	for _, enabled := range []bool{true, false} {
		s.C.Statistics.RollupEnabled = enabled
		s.cache.clear()
		for _, p := range paths {
			q := parsed[M](t, fetch(t, s, "GET", "/api/"+p, nil, 200))
			delete(q, "generatedAt")
			if enabled {
				before[p] = q
			} else if !reflect.DeepEqual(before[p], q) {
				t.Errorf("mismatch: %s %+v %+v", p, before[p], q)
			}
		}
		history := parsed[struct{ History []M }](t, fetch(t, s, "GET", "/api/overview", nil, 200)).History
		if len(history) != 14 || history[0]["skips"] != nil || num(history[13]["skips"]) != 101 {
			t.Fatalf("unexpected daily history: %v", history)
		}
		for _, tc := range []struct {
			user string
			want float64
		}{{"owner", 101}, {"other", 0}} {
			stats := parsed[struct{ Impact []M }](t, fetch(t, s, "GET", "/api/contributionStats?publicUserID="+hash(tc.user, 5000), nil, 200))
			if len(stats.Impact) != 90 || stats.Impact[0]["status"] != "unavailable" || stats.Impact[89]["status"] != "partial" || stats.Impact[89]["skips"] != tc.want {
				t.Fatalf("unexpected impact for %s with rollups=%t: %v", tc.user, enabled, stats.Impact)
			}
		}
	}
	if num(before["overview"]["totals"].(M)["skips"]) != 101 {
		t.Fatal(before)
	}
}
func TestRelease(t *testing.T) {
	s := fixture(t)
	t.Setenv("UPDATE_PUBLISH_KEY", strings.Repeat("x", 36))
	fetch(t, s, "GET", "/api/update", nil, 404)
	v := M{"channel": "stable", "version": "1.2.3", "releaseUrl": "https://github.com/BilibiliSponsorBlock/plugin/releases/tag/v1.2.3"}
	fetch(t, s, "POST", "/api/update", v, 401)
	req := httptest.NewRequest("POST", "/api/update", bytes.NewReader(encode(v)))
	req.Header.Set("Authorization", "Bearer "+os.Getenv("UPDATE_PUBLISH_KEY"))
	w := httptest.NewRecorder()
	s.ServeHTTP(w, req)
	if w.Code != 200 {
		t.Fatal(w.Code, w.Body.String())
	}
	fetch(t, s, "GET", "/api/update", nil, 200)
}
func TestSnapshots(t *testing.T) {
	ctx := context.Background()
	source := fixture(t)
	c := testConfig(t)
	c.Postgres.DB += "_snapshot_" + sha(uuid())[:10]
	c.Redis.Enabled = true
	target, err := New(c)
	if err != nil {
		t.Fatal(err)
	}
	defer target.Close()
	for _, s := range []*Server{source, target} {
		s.C.Mode = "production"
		s.C.Mirror.Enabled = true
		s.mirror.node.ID = uuid()
		if e := s.mirror.setup(); e != nil {
			t.Fatal(e)
		}
	}
	// A distributed snapshot must neither copy the primary login nor erase the local one.
	for role, s := range map[string]*Server{"primary": source, "mirror": target} {
		exec(ctx, s.db, `INSERT INTO private.admin_credentials(role,id_hash,salt,password_hash) VALUES($1,$2,$3,$4)`, role, sha(role), make([]byte, 16), make([]byte, 32))
	}
	exec(ctx, source.db, `UPDATE public.config SET value='47' WHERE key='version'`)
	if err := source.mirror.backup(ctx); err == nil || !strings.Contains(err.Error(), "current schema") {
		t.Fatalf("snapshot before schema upgrade: %v", err)
	}
	exec(ctx, source.db, `UPDATE public.config SET value='48' WHERE key='version'`)
	key := seed(t, source, "snapshot")
	exec(ctx, source.db, `INSERT INTO "userNames" VALUES('test',$1,0)`, "测试\n\\\t")
	if e := source.mirror.backup(ctx); e != nil {
		t.Fatal(e)
	}
	snap := parsed[manifest](t, string(encode(state(ctx, source.db, "snapshot"))))
	active := []string{"go:video:" + key + compressedSuffix, "vip.temp." + key}
	untouched := []string{"segments.v5.YouTube.videoID." + key, "sha.hash." + key}
	for _, k := range append(active, untouched...) {
		if err := target.redis.Set(ctx, k, "fixture", time.Minute).Err(); err != nil {
			t.Fatal(err)
		}
	}
	if e := target.mirror.restore(ctx, snap, source.C.Mirror.BackupDirectory+"/"+snap.ID+"/business.sql.gz"); e != nil {
		t.Fatal(e)
	}
	if n, err := target.redis.Exists(ctx, active...).Result(); err != nil || n != 0 {
		t.Fatal("stale business cache", n, err)
	}
	if n, err := target.redis.Exists(ctx, untouched...).Result(); err != nil || n != 2 {
		t.Fatal("unrelated cache evicted", n, err)
	}
	if n, e := source.mirror.publish(ctx); n != 2 || e != nil {
		t.Fatal(n, e)
	}
	for i := range 12 {
		exec(ctx, source.db, `UPDATE "sponsorTimes" SET views=views+1 WHERE "UUID"=$1`, key)
		if i == 5 {
			exec(ctx, source.db, `UPDATE "sponsorTimes" SET votes=votes+1 WHERE "UUID"=$1`, key)
		}
	}
	if _, e := source.mirror.publish(ctx); e != nil {
		t.Fatal(e)
	}
	for _, r := range rows(ctx, source.db, `SELECT * FROM private.mirror_log ORDER BY sequence`) {
		for range 2 {
			if e := target.mirror.apply(ctx, snap.Epoch, str(r, "sequence"), str(r, "transaction_id"), str(r, "payload"), str(r, "digest")); e != nil {
				t.Fatal(e)
			}
		}
	}
	v := one(ctx, target.db, `SELECT views,votes FROM "sponsorTimes" WHERE "UUID"=$1`, key)
	if num(v["views"]) != 12 || num(v["votes"]) != 2 {
		t.Fatal(v)
	}
	if local := rows(ctx, target.db, `SELECT role,id_hash FROM private.admin_credentials`); len(local) != 1 || local[0]["role"] != "mirror" || local[0]["id_hash"] != sha("mirror") {
		t.Fatal("snapshot restore or replication changed local admin credentials")
	}
	if num(one(ctx, target.db, "select count(*) n from private.mirror_capture")["n"]) != 0 {
		t.Fatal("recapture")
	}
}
