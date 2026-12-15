package test

import (
	"bytes"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"strings"
	"testing"
)

type segment struct {
	UUID          string    `json:"UUID"`
	Category      string    `json:"category"`
	ActionType    string    `json:"actionType"`
	Segment       []float64 `json:"segment"`
	VideoDuration float64   `json:"videoDuration"`
}

func segmentBody(category, action string, start, end float64) object {
	return object{"segment": []float64{start, end}, "category": category, "actionType": action}
}

func submission(video, user string, segments ...object) object {
	return object{"videoID": video, "cid": "1", "userID": user, "segments": segments}
}

func submit(t *testing.T, p *process, video, user string, segments ...object) []segment {
	t.Helper()
	out := decode[[]segment](t, p.request(t, "POST", "/api/skipSegments", submission(video, user, segments...), 200))
	if len(out) != len(segments) {
		t.Fatalf("submission returned %d UUIDs for %d segments", len(out), len(segments))
	}
	for _, item := range out {
		if !regexp.MustCompile(`^[a-f0-9]{65}$`).MatchString(item.UUID) {
			t.Fatalf("invalid submission UUID: %q", item.UUID)
		}
	}
	return out
}

func setVIP(t *testing.T, p *process, privateID string, enabled bool) {
	t.Helper()
	p.request(t, "POST", "/api/addUserAsVIP", object{"userID": publicID(privateID), "adminUserID": "testUserId", "enabled": enabled}, 200)
}

func equal(t *testing.T, got, want any) {
	t.Helper()
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %#v, want %#v", got, want)
	}
}

func TestGoHTTP(t *testing.T) {
	f := newFixture(t)
	t.Run("init_database", func(t *testing.T) {
		// Repeated init must be idempotent and must exit without opening HTTP.
		for range 2 {
			runCLI(t, f.binary, f.dir, map[string]string{"mode": "init-db-and-exit"}, true, "-config", f.configPath)
		}
		equal(t, f.scalar(t, `SELECT value::int FROM public.config WHERE key='version'`), 47)
		equal(t, f.scalar(t, `SELECT value::int FROM private.config WHERE key='version'`), 22)
	})
	p := f.start(t)
	t.Run("health_and_routing", func(t *testing.T) {
		runCLI(t, f.binary, f.dir, map[string]string{"port": p.port}, true, "-config", f.configPath, "-healthcheck")
		status := decode[object](t, p.request(t, "GET", "/api/status", nil, 200))
		equal(t, status["db"], float64(47))
		equal(t, status["role"], "primary")
		caps := decode[object](t, p.request(t, "GET", "/api/capabilities", nil, 200))
		equal(t, caps["writePolicy"], "local")
		p.request(t, "GET", "/api/does-not-exist", nil, 404)
		p.request(t, "POST", "/api/noSegments", object{}, 404)
		p.request(t, "DELETE", "/api/noSegments", object{}, 404)
		p.request(t, "HEAD", "/api/voteOnSponsorTime", nil, 405)
		opts := p.request(t, "OPTIONS", "/api/skipSegments", nil, 204, http.Header{"Origin": {"https://example.invalid"}})
		if opts.header.Get("Access-Control-Allow-Origin") == "" {
			t.Fatal("missing CORS response")
		}
	})
	t.Run("frontend", func(t *testing.T) { testFrontend(t, f, p) })
	t.Run("submission_and_query", func(t *testing.T) { testSubmissionQuery(t, f, p) })
	t.Run("submission_validation", func(t *testing.T) { testSubmissionValidation(t, f, p) })
	t.Run("query_validation", func(t *testing.T) { testQueryValidation(t, p) })
	t.Run("votes", func(t *testing.T) { testVotes(t, f, p) })
	t.Run("users_and_permissions", func(t *testing.T) { testUsers(t, f, p) })
	t.Run("category_locks", func(t *testing.T) { testLocks(t, p) })
	t.Run("warnings_and_bans", func(t *testing.T) { testModeration(t, f, p) })
	t.Run("restart_and_read_only", func(t *testing.T) {
		video, owner := "restart-video", "restart-owner"
		created := submit(t, p, video, owner, segmentBody("sponsor", "skip", 10, 20))
		p.stop(t)
		runCLI(t, f.binary, f.dir, map[string]string{"port": p.port}, false, "-config", f.configPath, "-healthcheck")
		// Persisted submissions survive a fresh process, with writes disabled by
		// startup config. This also checks configuration is actually consumed.
		f.config["readOnly"], f.config["createDatabaseIfNotExist"] = true, false
		f.saveConfig(t)
		restarted := f.start(t)
		got := decode[[]segment](t, restarted.request(t, "GET", query("/api/skipSegments", "videoID", video), nil, 200))
		if len(got) != 1 {
			t.Fatalf("lost persisted submission on restart: %#v", got)
		}
		equal(t, got[0].UUID, created[0].UUID)
		caps := decode[object](t, restarted.request(t, "GET", "/api/capabilities", nil, 200))
		equal(t, caps["writePolicy"], "disabled")
		for _, method := range []string{"POST", "GET"} {
			r := restarted.request(t, method, query("/api/voteOnSponsorTime", "UUID", got[0].UUID, "userID", owner, "type", "0"), nil, 405)
			equal(t, decode[object](t, r)["error"], "read_only")
		}
		restarted.request(t, "POST", "/api/skipSegments", submission("read-only-video", owner, segmentBody("sponsor", "skip", 1, 10)), 405)
		restarted.stop(t)
	})
}

func testFrontend(t *testing.T, f *fixture, p *process) {
	index, err := os.ReadFile(filepath.Join(f.dir, "web", "dist", "index.html"))
	if err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{"/", "/rank", "/community", "/install", "/rank?sort=views", "/community/"} {
		r := p.request(t, "GET", path, nil, 200)
		if !bytes.Equal(r.body, index) || !strings.Contains(r.header.Get("Content-Type"), "text/html") || !strings.Contains(r.header.Get("Cache-Control"), "max-age=0") {
			hint := ""
			if bytes.Contains(r.body, []byte("local.adguard.org")) {
				hint = "; local AdGuard rewrote the response: run this byte-integrity test in an environment without HTTP injection"
			}
			t.Errorf("incorrect SPA response at %s: body matches=%v (%d vs %d bytes), Content-Type=%q, Cache-Control=%q%s", path, bytes.Equal(r.body, index), len(r.body), len(index), r.header.Get("Content-Type"), r.header.Get("Cache-Control"), hint)
		}
	}
	asset := regexp.MustCompile(`src=["'](/assets/[^"'?]+\.js)["']`).FindSubmatch(index)
	if len(asset) != 2 {
		t.Fatal("built frontend index must reference a JavaScript asset under /assets/")
	}
	r := p.request(t, "GET", string(asset[1]), nil, 200)
	if !strings.Contains(r.header.Get("Content-Type"), "javascript") || len(r.body) == 0 {
		t.Fatal("frontend JavaScript asset is missing or has the wrong content type")
	}
	equal(t, len(p.request(t, "HEAD", "/install", nil, 200).body), 0)
	for _, path := range []string{
		"/config.json", "/config.json5", "/.env", "/go.mod", "/api", "/api/missing", "/API/missing",
		"/assets/missing.js", "/not-a-page", "/rank/missing", "/%2e%2e%2fconfig.json", "/%2e%2e%2fconfig.json5",
	} {
		r := p.request(t, "GET", path, nil, 404)
		if bytes.Contains(r.body, []byte("http-test-private-marker")) || bytes.Equal(r.body, index) {
			t.Fatalf("private file or SPA leaked at %s", path)
		}
	}
	p.request(t, "POST", "/rank", nil, 404)
}

func testSubmissionQuery(t *testing.T, f *fixture, p *process) {
	video, owner := "roundtrip-video", "roundtrip-owner"
	created := submit(t, p, video, owner, segmentBody("sponsor", "skip", 10, 20), segmentBody("intro", "mute", 40, 50))
	for _, schema := range []string{"public", "private"} {
		equal(t, f.scalar(t, `SELECT count(*) FROM `+schema+`."sponsorTimes" WHERE "videoID"=$1`, video), 2)
	}
	path := query("/api/skipSegments", "videoID", video)
	r := p.request(t, "GET", path, nil, 200)
	got := decode[[]segment](t, r)
	if len(got) != 2 {
		t.Fatalf("unexpected segment count: %#v", got)
	}
	for i, item := range got {
		equal(t, item.UUID, created[i].UUID)
		equal(t, item.Segment, created[i].Segment)
		equal(t, item.Category, created[i].Category)
		equal(t, item.VideoDuration, float64(120))
	}
	filtered := decode[[]segment](t, p.request(t, "GET", query("/api/skipSegments", "videoID", video, "category", "intro", "actionType", "mute"), nil, 200))
	if len(filtered) != 1 || filtered[0].UUID != created[1].UUID {
		t.Fatalf("category/action filter: %#v", filtered)
	}
	for _, prefix := range []string{videoHash(video)[:4], strings.ToUpper(videoHash(video)[:32])} {
		groups := decode[[]struct {
			VideoID  string
			Segments []segment
		}](t, p.request(t, "GET", "/api/skipSegments/"+prefix, nil, 200))
		found := false
		for _, group := range groups {
			if group.VideoID == video {
				found = len(group.Segments) == 2 && group.Segments[0].UUID == created[0].UUID
			}
		}
		if !found {
			t.Fatalf("hash lookup lost submitted video: %#v", groups)
		}
	}
	if tag := r.header.Get("ETag"); tag == "" {
		t.Fatal("segment query missing ETag")
	} else {
		equal(t, len(p.request(t, "GET", path, nil, 304, http.Header{"If-None-Match": {tag}}).body), 0)
	}
	p.request(t, "POST", "/api/skipSegments", submission(video, owner, segmentBody("sponsor", "skip", 10, 20)), 409)
	info := decode[[]object](t, p.request(t, "GET", query("/api/segmentInfo", "UUID", created[0].UUID), nil, 200))
	equal(t, info[0]["userID"], publicID(owner))
	equal(t, info[0]["service"], "YouTube")
	search := decode[object](t, p.request(t, "GET", query("/api/searchSegments", "videoID", video, "actionTypes", `["skip","mute"]`, "limit", "1"), nil, 200))
	equal(t, search["segmentCount"], float64(2))
	equal(t, len(search["segments"].([]any)), 1)
	// The legacy query-parameter submission form and ignored service field
	// remain part of the public extension contract.
	legacy := p.request(t, "POST", query("/api/skipSegments", "videoID", "query-form-video", "userID", owner, "startTime", "1", "endTime", "10", "category", "sponsor", "service", "ignored-service"), nil, 200)
	legacyItems := decode[[]object](t, legacy)
	equal(t, len(legacyItems), 1)
	equal(t, legacyItems[0]["segment"], []any{"1", "10"})
	legacyID := legacyItems[0]["UUID"]
	equal(t, f.scalar(t, `SELECT count(*) FROM public."sponsorTimes" WHERE "UUID"=$1 AND service='YouTube'`, legacyID), 1)
	empty := decode[[]segment](t, p.request(t, "GET", query("/api/skipSegments", "videoID", "no-submissions"), nil, 200))
	equal(t, len(empty), 0)
	p.request(t, "GET", query("/api/searchSegments", "videoID", "no-submissions"), nil, 404)
}

func testSubmissionValidation(t *testing.T, f *fixture, p *process) {
	cases := []struct {
		name   string
		change func(object)
	}{
		{"missing_user", func(b object) { delete(b, "userID") }},
		{"missing_video", func(b object) { delete(b, "videoID") }},
		{"empty_segments", func(b object) { b["segments"] = []object{} }},
		{"unknown_field", func(b object) { b["unknownField"] = true }},
		{"duplicate_batch", func(b object) {
			b["segments"] = []object{segmentBody("sponsor", "skip", 1, 10), segmentBody("sponsor", "skip", 1, 10)}
		}},
		{"invalid_second_segment", func(b object) {
			b["segments"] = []object{segmentBody("sponsor", "skip", 1, 10), segmentBody("unknown_category", "skip", 30, 40)}
		}},
		{"negative_start", func(b object) { b["segments"] = []object{segmentBody("sponsor", "skip", -1, 10)} }},
		{"reversed_times", func(b object) { b["segments"] = []object{segmentBody("sponsor", "skip", 20, 10)} }},
		{"past_duration", func(b object) { b["segments"] = []object{segmentBody("sponsor", "skip", 110, 130)} }},
		{"zero_length_skip", func(b object) { b["segments"] = []object{segmentBody("sponsor", "skip", 10, 10)} }},
		{"invalid_action", func(b object) { b["segments"] = []object{segmentBody("sponsor", "poi", 10, 10)} }},
		{"nonzero_full", func(b object) { b["segments"] = []object{segmentBody("sponsor", "full", 1, 10)} }},
		{"comma_timestamp", func(b object) { b["segments"] = []object{{"segment": []any{"1,2", 10}, "category": "sponsor"}} }},
		{"noncanonical_cid", func(b object) { b["cid"] = "01" }},
		{"wrong_cid", func(b object) { b["cid"] = "2" }},
		{"invalid_duration", func(b object) { b["videoDuration"] = -1 }},
		{"missing_upstream_video", func(b object) { b["videoID"] = "knownWrongID" }},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			video := "invalid-" + tc.name
			body := submission(video, "validation-owner", segmentBody("sponsor", "skip", 1, 10))
			tc.change(body)
			p.request(t, "POST", "/api/skipSegments", body, 400)
			for _, schema := range []string{"public", "private"} {
				equal(t, f.scalar(t, `SELECT count(*) FROM `+schema+`."sponsorTimes" WHERE "videoID"=$1`, video), 0)
			}
		})
	}
	for _, field := range []string{"videoID", "cid", "userID", "videoDuration", "userAgent"} {
		t.Run("conflicting_"+field, func(t *testing.T) {
			body := submission("conflict-"+field, "validation-owner", segmentBody("sponsor", "skip", 1, 10))
			body["videoDuration"], body["userAgent"] = 120, "body-agent"
			p.request(t, "POST", query("/api/skipSegments", field, "different"), body, 400)
		})
	}
	for _, s := range []object{segmentBody("poi_highlight", "poi", 30, 30), segmentBody("sponsor", "full", 0, 0), segmentBody("padding", "skip", 10, 20)} {
		submit(t, p, "special-"+s["category"].(string), "special-owner", s)
	}
}

func testQueryValidation(t *testing.T, p *process) {
	for _, path := range []string{"/api/skipSegments?videoID=validation", "/api/skipSegments/abcd"} {
		separator := "&"
		if !strings.Contains(path, "?") {
			separator = "?"
		}
		for _, params := range [][]string{
			{"categories", `["sponsor",1]`}, {"actionTypes", `["skip",1]`},
			{"categories", `["sponsor","unknown"]`}, {"actionTypes", `["skip","unknown"]`},
			{"category", "unknown"}, {"actionType", "unknown"},
			{"category", "sponsor", "categories", `["sponsor"]`}, {"actionType", "skip", "actionTypes", `["skip"]`},
			{"requiredSegment", "removed"}, {"requiredSegments", "removed"},
		} {
			p.request(t, "GET", path+separator+strings.TrimPrefix(query("", params...), "?"), nil, 400)
		}
	}
	for _, cid := range []string{"1.5", "bad", "1e2", "0", "01"} {
		p.request(t, "GET", query("/api/skipSegments", "videoID", "validation", "cid", cid), nil, 400)
	}
	for _, prefix := range []string{"abc", "gggg", strings.Repeat("a", 33)} {
		p.request(t, "GET", "/api/skipSegments/"+prefix, nil, 400)
	}
	for _, prefix := range []string{"abcd", strings.Repeat("a", 32)} {
		p.request(t, "GET", "/api/skipSegments/"+prefix, nil, 200)
	}
	for _, path := range []string{"/api/skipSegments", "/api/searchSegments", "/api/segmentInfo", "/api/userInfo"} {
		p.request(t, "GET", path, nil, 400)
	}
}

func testVotes(t *testing.T, f *fixture, p *process) {
	vip, owner := "vote-vip", "vote-owner"
	setVIP(t, p, vip, true)
	defer setVIP(t, p, vip, false)
	created := submit(t, p, "vote-video", owner, segmentBody("sponsor", "skip", 10, 20))
	id := created[0].UUID
	for _, body := range []object{
		{}, {"userID": vip, "type": 1}, {"UUID": id, "userID": vip, "type": 999},
		{"UUID": id, "userID": vip, "type": "1abc"}, {"UUID": id, "userID": vip, "type": "1.0"},
		{"UUID": id, "userID": vip, "type": 1.9}, {"UUID": id, "userID": vip, "type": 1, "category": "sponsor"},
		{"UUID": id, "userID": vip, "type": 1, "unknownField": true},
		{"UUID": id, "userID": vip, "category": "poi_highlight"},
	} {
		p.request(t, "POST", "/api/voteOnSponsorTime", body, 400)
	}
	p.request(t, "POST", "/api/voteOnSponsorTime", object{"UUID": "unknown", "userID": vip, "type": 1}, 404)
	// A fresh user cannot manufacture an upvote. VIP votes must be idempotent,
	// persist privately, and invalidate the already-warmed public query cache.
	path := query("/api/skipSegments", "videoID", "vote-video")
	p.request(t, "GET", path, nil, 200)
	p.request(t, "POST", "/api/voteOnSponsorTime", object{"UUID": id, "userID": "no-contributions", "type": 1}, 200)
	equal(t, f.scalar(t, `SELECT votes::int FROM public."sponsorTimes" WHERE "UUID"=$1`, id), 0)
	for range 2 {
		p.request(t, "POST", "/api/voteOnSponsorTime", object{"UUID": id, "userID": vip, "type": 1}, 200)
	}
	equal(t, f.scalar(t, `SELECT votes::int FROM public."sponsorTimes" WHERE "UUID"=$1`, id), 1)
	equal(t, f.scalar(t, `SELECT count(*) FROM private.votes WHERE "UUID"=$1`, id), 1)
	p.request(t, "GET", query("/api/voteOnSponsorTime", "UUID", id, "userID", vip, "type", "0"), nil, 200)
	equal(t, f.scalar(t, `SELECT votes::int FROM public."sponsorTimes" WHERE "UUID"=$1`, id), -2)
	equal(t, len(decode[[]segment](t, p.request(t, "GET", path, nil, 200))), 0)
	p.request(t, "POST", "/api/voteOnSponsorTime", object{"UUID": id, "userID": "no-contributions", "type": 1}, 403)
	p.request(t, "POST", "/api/voteOnSponsorTime", object{"UUID": id, "userID": vip, "type": 1}, 200)
	equal(t, len(decode[[]segment](t, p.request(t, "GET", path, nil, 200))), 1)
	for range 2 {
		p.request(t, "POST", "/api/voteOnSponsorTime", object{"UUID": id, "userID": vip, "category": "intro"}, 200)
	}
	equal(t, f.scalar(t, `SELECT count(*) FROM public."sponsorTimes" WHERE "UUID"=$1 AND category='intro'`, id), 1)
	equal(t, f.scalar(t, `SELECT votes::int FROM public."categoryVotes" WHERE "UUID"=$1 AND category='intro'`, id), 500)
}

func testUsers(t *testing.T, f *fixture, p *process) {
	user := "native-user-private-token"
	hash := publicID(user)
	name := "%literal_name%"
	p.request(t, "POST", "/api/setUsername", object{"userID": user, "username": user}, 400)
	p.request(t, "POST", "/api/setUsername", object{"userID": user, "username": strings.Repeat("x", 65)}, 400)
	p.request(t, "POST", "/api/setUsername", object{"userID": user, "username": name}, 200)
	got := decode[object](t, p.request(t, "GET", query("/api/getUsername", "userID", user), nil, 200))
	equal(t, got["userName"], name)
	found := decode[[]object](t, p.request(t, "GET", query("/api/userID", "username", name, "exact", "true"), nil, 200))
	equal(t, found, []object{{"userID": hash, "userName": name}})
	p.request(t, "GET", query("/api/userID", "username", "%%%"), nil, 404)
	p.request(t, "POST", "/api/setUsername", object{"userID": user, "username": "second-name"}, 429)
	p.request(t, "POST", "/api/setUsername", object{"userID": "other-private-token", "username": user}, 400)
	info := decode[object](t, p.request(t, "GET", query("/api/userInfo", "publicUserID", hash, "values", `["userID","userName","vip","lastSegmentID"]`), nil, 200))
	equal(t, info, object{"userID": hash, "userName": name, "vip": false, "lastSegmentID": nil})
	p.request(t, "GET", query("/api/userInfo", "userID", user, "values", "[broken]"), nil, 400)
	p.request(t, "GET", query("/api/userInfo", "userID", user, "value", "invalid-value"), nil, 400)
	p.request(t, "POST", "/api/addUserAsVIP", object{"userID": hash, "enabled": true}, 400)
	p.request(t, "POST", "/api/addUserAsVIP", object{"userID": hash, "adminUserID": "wrong", "enabled": true}, 403)
	for _, enabled := range []bool{true, false} {
		setVIP(t, p, user, enabled)
		vip := decode[object](t, p.request(t, "GET", query("/api/isUserVIP", "userID", user), nil, 200))
		equal(t, vip, object{"hashedUserID": hash, "vip": enabled})
	}
	p.request(t, "POST", "/api/setUsername", object{"userID": hash, "adminUserID": "wrong", "username": "forced"}, 403)
	p.request(t, "POST", "/api/setUsername", object{"userID": hash, "adminUserID": "testUserId", "username": "moderated-name"}, 200)
	p.request(t, "POST", "/api/setUsername", object{"userID": user, "username": "cannot-change-locked-name"}, 200)
	equal(t, decode[object](t, p.request(t, "GET", query("/api/getUsername", "userID", user), nil, 200))["userName"], "moderated-name")
	equal(t, f.scalar(t, `SELECT count(*) FROM private."userNameLogs" WHERE "userID"=$1`, hash), 2)
}

func testLocks(t *testing.T, p *process) {
	vip, owner, video := "lock-vip", "lock-owner", "locked-video"
	setVIP(t, p, vip, true)
	defer setVIP(t, p, vip, false)
	body := object{"videoID": video, "userID": owner, "categories": []string{"sponsor"}, "actionTypes": []string{"skip"}, "reason": "reviewed-video"}
	for _, method := range []string{"POST", "DELETE"} {
		p.request(t, method, "/api/lockCategories", object{}, 400)
		p.request(t, method, "/api/lockCategories", body, 403)
	}
	body["userID"] = vip
	p.request(t, "POST", "/api/lockCategories", body, 200)
	locks := decode[object](t, p.request(t, "GET", query("/api/lockCategories", "videoID", video), nil, 200))
	equal(t, locks["reason"], "reviewed-video")
	equal(t, locks["categories"], []any{"sponsor"})
	reasons := decode[[]object](t, p.request(t, "GET", query("/api/lockReason", "videoID", video, "category", "sponsor"), nil, 200))
	equal(t, reasons[0]["locked"], float64(1))
	equal(t, reasons[0]["userID"], publicID(vip))
	byHash := decode[[]object](t, p.request(t, "GET", "/api/lockCategories/"+videoHash(video)[:4], nil, 200))
	if len(byHash) != 1 || byHash[0]["videoID"] != video {
		t.Fatalf("lock hash response: %#v", byHash)
	}
	rejected := p.request(t, "POST", "/api/skipSegments", submission(video, owner, segmentBody("sponsor", "skip", 10, 20)), 403)
	if !bytes.Contains(rejected.body, []byte("reviewed-video")) {
		t.Fatal("locked submission did not include moderator reason")
	}
	submit(t, p, video, owner, segmentBody("sponsor", "mute", 30, 40))
	submit(t, p, video, vip, segmentBody("sponsor", "skip", 50, 60))
	// DELETE without actionTypes removes skip/mute, preserving full-video locks.
	body["actionTypes"] = []string{"full"}
	p.request(t, "POST", "/api/lockCategories", body, 200)
	body["actionTypes"] = []string{}
	p.request(t, "DELETE", "/api/lockCategories", body, 400)
	delete(body, "actionTypes")
	p.request(t, "DELETE", "/api/lockCategories", body, 200)
	p.request(t, "GET", query("/api/lockCategories", "videoID", video), nil, 404)
	p.request(t, "GET", query("/api/lockCategories", "videoID", video, "actionType", "full"), nil, 200)
	submit(t, p, video, owner, segmentBody("sponsor", "skip", 10, 20))
	body["actionTypes"] = []string{"full"}
	p.request(t, "DELETE", "/api/lockCategories", body, 200)
	for _, endpoint := range []string{"/api/clearCache", "/api/purgeAllSegments"} {
		p.request(t, "POST", endpoint, object{"videoID": video, "userID": owner}, 403)
		p.request(t, "POST", endpoint, object{"videoID": video, "userID": vip}, 200)
	}
	equal(t, len(decode[[]segment](t, p.request(t, "GET", query("/api/skipSegments", "videoID", video), nil, 200))), 0)
}

func testModeration(t *testing.T, f *fixture, p *process) {
	vip, owner := "moderator-private", "warned-private"
	setVIP(t, p, vip, true)
	defer setVIP(t, p, vip, false)
	warning := object{"issuerUserID": "not-a-vip", "userID": publicID(owner), "reason": "Please check segment boundaries"}
	p.request(t, "POST", "/api/warnUser", warning, 403)
	warning["issuerUserID"] = vip
	p.request(t, "POST", "/api/warnUser", warning, 200)
	p.request(t, "POST", "/api/warnUser", warning, 409)
	blocked := submission("warning-video", owner, segmentBody("sponsor", "skip", 10, 20))
	r := p.request(t, "POST", "/api/skipSegments", blocked, 403)
	if !bytes.Contains(r.body, []byte(publicID(owner))) || !bytes.Contains(r.body, []byte(warning["reason"].(string))) {
		t.Fatal("submission warning must include the public ID and moderator reason")
	}
	info := decode[object](t, p.request(t, "GET", query("/api/userInfo", "userID", owner, "values", `["warnings","warningReason"]`), nil, 200))
	equal(t, info["warnings"], float64(1))
	p.request(t, "POST", "/api/warnUser", object{"userID": owner, "enabled": false}, 200)
	created := submit(t, p, "warning-video", owner, segmentBody("sponsor", "skip", 10, 20))
	ban := object{"adminUserID": "not-a-vip", "userID": publicID(owner), "enabled": true}
	p.request(t, "POST", "/api/shadowBanUser", ban, 403)
	ban["adminUserID"] = vip
	p.request(t, "POST", "/api/shadowBanUser", ban, 200)
	equal(t, f.scalar(t, `SELECT "shadowHidden"::int FROM public."sponsorTimes" WHERE "UUID"=$1`, created[0].UUID), 1)
	info = decode[object](t, p.request(t, "GET", query("/api/userInfo", "userID", owner, "value", "banned"), nil, 200))
	equal(t, info["banned"], true)
	ban["enabled"] = false
	p.request(t, "POST", "/api/shadowBanUser", ban, 200)
	equal(t, f.scalar(t, `SELECT "shadowHidden"::int FROM public."sponsorTimes" WHERE "UUID"=$1`, created[0].UUID), 0)
}
