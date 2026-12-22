package server

import (
	"context"
	"encoding/json"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestMirrorSkipsShadowHiddenSegments(t *testing.T) {
	c := Defaults()
	c.Mode = "mirror"
	s := &Server{C: c, cache: newCache(4096), mirror: &mirrorService{}}
	s.mirror.ready.Store(true)
	id := "BV9999999999"
	prefix := sha(id)[:4]
	rows := encode([]M{
		{"videoID": id, "hashedVideoID": sha(id), "UUID": "hidden", "category": "sponsor", "actionType": "skip", "startTime": 1, "endTime": 5, "shadowHidden": 1},
		{"videoID": id, "hashedVideoID": sha(id), "UUID": "visible", "category": "sponsor", "actionType": "skip", "startTime": 6, "endTime": 9, "shadowHidden": 0},
	})
	// No database is attached: even a cached shadow-hidden row must not trigger an IP lookup.
	s.cache.set("go:video:"+id, rows, time.Minute, 0)
	s.cache.set("go:prefix:"+prefix, rows, time.Minute, 0)
	for _, path := range []string{"/api/skipSegments?videoID=" + id, "/api/skipSegments/" + prefix} {
		body := fetch(t, s, "GET", path, nil, 200)
		if strings.Contains(body, "hidden") || !strings.Contains(body, "visible") {
			t.Fatalf("unexpected mirror segments: %s", body)
		}
	}
	fetch(t, s, "POST", "/api/addUserAsVIP", M{"userID": "x"}, 403)
}

func TestBuildVersion(t *testing.T) {
	commit, tag := Commit, ReleaseTag
	t.Cleanup(func() { Commit, ReleaseTag = commit, tag })
	Commit = "b167aee5ad56f603ec3c98b4bc3d958e4e90c9ad"
	m := &mirrorService{s: &Server{C: Defaults()}}
	for _, tc := range []struct{ tag, want string }{{"", Commit}, {"v1.4.0-rc.1", "v1.4.0-rc.1"}} {
		ReleaseTag = tc.tag
		st := m.status()
		if st["commit"] != Commit || st["version"] != tc.want {
			t.Fatalf("tag %q: %v", tc.tag, st)
		}
	}
}

func TestPublicNodes(t *testing.T) {
	s := fixture(t)
	for _, endpoint := range []string{"/api/status", "/api/mirror/status"} {
		st := parsed[M](t, fetch(t, s, "GET", endpoint, nil, 200))
		if st["commit"] != Commit || st["version"] != buildVersion() {
			t.Fatalf("missing build information on %s: %v", endpoint, st)
		}
	}
	const path = "/api/mirror/nodes"
	s.C.Mirror.DirectoryEnabled = true
	s.C.Mirror.PrimaryURL = "https://main.example.org/"
	read := func() []M {
		t.Helper()
		w := call(s, "GET", "https://untrusted.example.org"+path, nil)
		if w.Code != 200 || w.Header().Get("Cache-Control") != "no-store" || w.Header().Get("Access-Control-Allow-Origin") != "*" {
			t.Fatalf("public nodes: %d %v", w.Code, w.Header())
		}
		var data struct {
			Nodes     []M
			UpdatedAt string
		}
		if err := json.Unmarshal(w.Body.Bytes(), &data); err != nil || data.UpdatedAt == "" || len(data.Nodes) == 0 {
			t.Fatalf("missing node directory: %v", err)
		}
		main := data.Nodes[0]
		if main["type"] != "primary" || main["url"] != "https://main.example.org" || main["domain"] != "main.example.org" || main["name"] != "主站" || main["online"] != true {
			t.Fatalf("wrong primary: %v", main)
		}
		return data.Nodes
	}
	const list = "/api/mirror/list"
	readList := func() []M {
		t.Helper()
		r := parsed[struct {
			Mirrors   []M
			UpdatedAt string
		}](t, fetch(t, s, "GET", list, nil, 200))
		if len(r.Mirrors) == 0 || r.UpdatedAt == "" {
			t.Fatal("missing primary or update time in mirror list")
		}
		ids := map[string]bool{}
		for _, node := range r.Mirrors {
			id := str(node, "id")
			if !uuidPattern.MatchString(id) || ids[id] || node["lastSeen"] == nil {
				t.Fatalf("invalid list entry: %v", node)
			}
			ids[id] = true
		}
		return r.Mirrors
	}
	initial := readList()
	if initial[0]["version"] != buildVersion() || initial[0]["commit"] != Commit {
		t.Fatal("primary build information missing from mirror list")
	}
	if len(read()) != 1 || len(initial) != 1 || initial[0]["type"] != "primary" || initial[0]["url"] != "https://main.example.org" {
		t.Fatal("disabled replication must return only the primary")
	}
	s.C.Mirror.Enabled = true
	s.mirror.node.ID = uuid()
	if _, err := createMirrorInvitation(s.db, "pending"); err != nil {
		t.Fatal(err)
	}
	if len(read()) != 1 {
		t.Fatal("unclaimed invitation was listed")
	}
	exec(s.ctx, s.db, `INSERT INTO private.mirror(id,name,url,public_key,enabled,verified_at,last_seen,status,token)
		SELECT gen_random_uuid(),label,'https://'||label||'.example.org','key-private',label<>'revoked',
			CASE WHEN label='stale' THEN now()-interval '11 minutes' WHEN label<>'unverified' THEN now() END,
			CASE WHEN label='silent' THEN now()-interval '16 minutes' ELSE now() END,
			jsonb_build_object('ready',label<>'loading','commit',CASE WHEN label='loading' THEN 'bad value' ELSE 'ab123' END,
				'version',CASE WHEN label='serving' THEN 'v1.3.0' WHEN label='loading' THEN 'invalid label' END,'extra','private'),label||'-secret'
		FROM unnest(ARRAY['serving','silent','loading','stale','revoked','unverified','main']) AS label`)
	nodes := read()
	if len(nodes) != 5 || nodes[1]["name"] != "serving" || strings.Contains(string(encode(nodes)), "private") || strings.Contains(string(encode(nodes)), "secret") {
		t.Fatalf("wrong public projection: %v", nodes)
	}
	for _, node := range nodes[1:] {
		name := str(node, "name")
		if node["type"] != "mirror" || node["domain"] != name+".example.org" || node["url"] != "https://"+name+".example.org" || node["lastSeen"] == nil || node["verifiedAt"] == nil || len(node) != 10 {
			t.Fatalf("wrong mirror fields: %v", node)
		}
		wantVersion := node["commit"]
		if name == "serving" {
			wantVersion = "v1.3.0"
		}
		if node["version"] != wantVersion {
			t.Fatalf("wrong release or dev version: %v", node)
		}
		if node["online"] != (name == "serving") || node["ready"] != (name != "loading") || (name == "loading" && node["commit"] != nil) {
			t.Fatalf("wrong status: %v", node)
		}
	}
	s.C.Mirror.PrimaryURLs = []string{
		"https://alias.example.org/", "https://MAIN.example.org:443", "https://ALIAS.example.org",
		"https://alias.example.org:8443", "https://silent.example.org", "https://main.example.org",
	}
	nodes = read()
	want := []string{"https://main.example.org", "https://alias.example.org", "https://alias.example.org:8443", "https://silent.example.org"}
	if len(nodes) != len(want)+3 {
		t.Fatalf("expected unique primary addresses and three remaining mirrors: %v", nodes)
	}
	for i, addr := range want {
		n := nodes[i]
		if n["type"] != "primary" || n["url"] != addr || n["online"] != nodes[0]["online"] || n["lastSeen"] != nodes[0]["lastSeen"] {
			t.Fatalf("primary address %d: %v", i, n)
		}
	}
	if nodes[2]["domain"] != "alias.example.org" || nodes[len(want)]["type"] != "mirror" || nodes[len(want)]["name"] != "serving" {
		t.Fatalf("unexpected domains or mirror order: %v", nodes)
	}
	entries := readList()
	if len(entries) != len(want)+1 || entries[0]["id"] != initial[0]["id"] {
		t.Fatalf("expected stable primary IDs and one online mirror: %v", entries)
	}
	for i, addr := range want {
		if entries[i]["type"] != "primary" || entries[i]["url"] != addr || entries[i]["domain"] != nodes[i]["domain"] {
			t.Fatalf("incorrect primary list entry %d: %v", i, entries[i])
		}
	}
	if edge := entries[len(want)]; edge["type"] != "mirror" || edge["name"] != "serving" || edge["commit"] != "ab123" || edge["version"] != "v1.3.0" {
		t.Fatalf("incorrect online mirror: %v", edge)
	}
	s.C.Mirror.PrimaryURL = "https://user:password@invalid.example.org"
	fetch(t, s, "GET", path, nil, 503)
	fetch(t, s, "GET", list, nil, 503)
	s.C.Mirror.DirectoryEnabled = false
	fetch(t, s, "GET", path, nil, 404)
	fetch(t, s, "GET", list, nil, 404)
	s.C.Mirror.DirectoryEnabled = true
	s.C.Mode = "mirror"
	fetch(t, s, "GET", path, nil, 404)
}

func TestMirrorTLS(t *testing.T) {
	ctx := context.Background()
	primary := fixture(t)
	mirror := fixture(t)
	mainAPI, edgeAPI := httptest.NewTLSServer(primary), httptest.NewTLSServer(mirror)
	defer mainAPI.Close()
	defer edgeAPI.Close()
	primary.C.Mode = "production"
	mirror.C.Mode = "mirror"
	mirror.C.Mirror.UploadBatchSize = 4
	mirror.C.Mirror.UploadQueueCapacity = 32
	for _, s := range []*Server{primary, mirror} {
		s.C.Mirror.Enabled = true
		s.C.Mirror.RequestMaxBytes = 16384
		s.C.Mirror.Name = "test"
		s.C.Mirror.PrimaryURL = mainAPI.URL
		s.C.Mirror.PrimaryURLs = []string{mainAPI.URL, "https://alias.example.org"}
		s.C.Mirror.PublicURL = edgeAPI.URL
		if e := s.mirror.init(); e != nil {
			t.Fatal(e)
		}
	}
	// Pin the fixture CA to its two in-process servers. Production transports reject loopback.
	primary.mirror.client = edgeAPI.Client()
	mirror.mirror.client = mainAPI.Client()
	mirror.run(mirror.mirror.forwardLoop)
	id := mirror.mirror.node.ID
	secret, err := createMirrorInvitation(primary.db, "edge")
	if err != nil {
		t.Fatal(err)
	}
	mirror.C.Mirror.Token = secret
	k := seed(t, primary, "BV9999999999")
	oldReceipt := uuid()
	exec(ctx, primary.db, `INSERT INTO private.mirror_operation_receipts(node_id,operation_id,digest,result,created_at)
		VALUES($1,$2,'digest','result',now()-interval '32 days')`, id, oldReceipt)
	exec(ctx, primary.db, `INSERT INTO public."videoInfo" ("videoID",cid,"channelID",title,part,"partTitle",published) VALUES ('bv','1','owner','video',1,'snapshot',120)`)
	if e := primary.mirror.backup(ctx); e != nil {
		t.Fatal(e)
	}
	if e := mirror.mirror.sync(ctx); e != nil {
		t.Fatal(e)
	}
	if one(ctx, mirror.db, `SELECT "partTitle" FROM public."videoInfo" WHERE "videoID"='bv'`)["partTitle"] != "snapshot" {
		t.Fatal("snapshot lost part title")
	}
	const receiptQuery = `SELECT 1 FROM private.mirror_operation_receipts WHERE node_id=$1 AND operation_id=$2`
	if one(ctx, mirror.db, receiptQuery, id, oldReceipt) == nil {
		t.Fatal("snapshot lost operation receipt")
	}
	if err := primary.mirror.cleanupReceipts(ctx, time.Now()); err != nil {
		t.Fatal(err)
	}
	exec(ctx, primary.db, `UPDATE public."videoInfo" SET "partTitle"='incremental' WHERE "videoID"='bv'`)
	// Older manifests must never be relabeled or served by direct download.
	snap := parsed[manifest](t, string(encode(state(ctx, primary.db, "snapshot"))))
	for _, v := range []schemaVersions{{"47", "23"}, {"48", "23"}, {"49", "24"}, {"50", "23"}} {
		stale := snap
		stale.Versions = v
		store(ctx, primary.db, "snapshot", stale)
		if err := mirror.mirror.primary(ctx, "snapshot", nil, &manifest{}); err != upstreamError(503) {
			t.Fatalf("stale manifest: %v", err)
		}
		if err := mirror.mirror.primary(ctx, "snapshot/"+snap.ID+"/download", nil, &M{}); err != upstreamError(409) {
			t.Fatalf("stale download: %v", err)
		}
	}
	store(ctx, primary.db, "snapshot", snap)
	if !mirror.mirror.ready.Load() {
		t.Fatal("not ready")
	}
	fetch(t, mirror, "GET", "/api/skipSegments?videoID=BV9999999999", nil, 200)
	var g sync.WaitGroup
	for range 20 {
		g.Add(1)
		go func() {
			defer g.Done()
			r := call(mirror, "POST", "/api/viewedVideoSponsorTime", M{"UUID": k})
			if r.Code != 200 || r.Header().Get("X-Mirror-Write-Status") != "forwarded" {
				t.Errorf("forwarding: %d %s", r.Code, r.Body.String())
			}
		}()
	}
	g.Wait()
	metrics := &mirror.mirror.uploadStats
	if cap(mirror.mirror.uploads) != 32 || metrics.events.Load() != 20 || metrics.batches.Load() < 5 || metrics.failed.Load() != 0 || metrics.lastSuccess.Load() == 0 {
		t.Fatal("incorrect batch size, capacity or upload metrics")
	}
	op := operation{uuid(), "viewedVideoSponsorTime", time.Now().UnixMilli(), M{}, M{"UUID": k}, "192.0.2.1", "test"}
	conflict := op
	conflict.Agent = "different content"
	for range 2 {
		rs, e := mirror.mirror.send(ctx, []operation{op, op, conflict}, true)
		if e != nil || len(rs) != 3 || rs[0].Status != 200 || rs[1].Status != 200 || rs[2].Status != 409 {
			t.Fatal(rs, e)
		}
	}
	for i := range 124 {
		exec(ctx, primary.db, `UPDATE public."sponsorTimes" SET views=views+1 WHERE "UUID"=$1`, k)
		if i == 49 {
			exec(ctx, primary.db, `INSERT INTO "userNames" VALUES('unicode',$1,0)`, strings.Repeat("镜像👍", 3000))
		}
	}
	if n, e := primary.mirror.publish(ctx); e != nil || n < 125 {
		t.Fatal(n, e)
	}
	for range 2 {
		if e := mirror.mirror.sync(ctx); e != nil {
			t.Fatal(e)
		}
	}
	for _, s := range []*Server{primary, mirror} {
		if one(ctx, s.db, receiptQuery, id, oldReceipt) != nil {
			t.Fatalf("%s retained expired operation receipt after sync", s.C.Mode)
		}
		if v := num(one(ctx, s.db, `SELECT views FROM "sponsorTimes" WHERE "UUID"=$1`, k)["views"]); v != 145 {
			t.Fatalf("%s views %v", s.C.Mode, v)
		}
	}
	if one(ctx, mirror.db, `SELECT "partTitle" FROM public."videoInfo" WHERE "videoID"='bv'`)["partTitle"] != "incremental" {
		t.Fatal("incremental sync lost part title")
	}
	if got := num(one(ctx, mirror.db, "SELECT count(*) n FROM private.segment_daily_stats")["n"]); got != 0 {
		t.Fatalf("unexpected replicated daily stats: %v", got)
	}
	if got := num(one(ctx, primary.db, "SELECT sum(skip_count) n FROM private.segment_daily_stats")["n"]); got != 21 {
		t.Fatalf("primary count %v", got)
	}
	if got := str(one(ctx, mirror.db, `SELECT "userName" FROM "userNames" WHERE "userID"='unicode'`), "userName"); got != strings.Repeat("镜像👍", 3000) {
		t.Fatal("chunk mismatch")
	}
	resp, err := mainAPI.Client().Get(mainAPI.URL + "/api/mirror/nodes")
	if err != nil {
		t.Fatal(err)
	}
	var directory struct{ Nodes []M }
	err = json.NewDecoder(resp.Body).Decode(&directory)
	resp.Body.Close()
	if err != nil || resp.StatusCode != 200 || len(directory.Nodes) != 3 ||
		directory.Nodes[0]["url"] != mainAPI.URL || directory.Nodes[1]["url"] != "https://alias.example.org" ||
		directory.Nodes[2]["url"] != edgeAPI.URL || directory.Nodes[2]["online"] != true {
		t.Fatalf("anonymous node directory after sync: %v %v", directory, err)
	}
	report := one(ctx, primary.db, `SELECT status->>'version' AS version,status->>'commit' AS commit FROM private.mirror WHERE id=$1`, id)
	if report["version"] != buildVersion() || report["commit"] != Commit || directory.Nodes[2]["version"] != buildVersion() {
		t.Fatalf("reported build missing from directory: %v %v", report, directory.Nodes[2])
	}
	const list = "/api/mirror/list"
	mirrors := parsed[struct{ Mirrors []M }](t, fetch(t, mirror, "GET", list, nil, 200))
	if len(mirrors.Mirrors) != 3 || mirrors.Mirrors[0]["url"] != mainAPI.URL || mirrors.Mirrors[1]["url"] != "https://alias.example.org" ||
		mirrors.Mirrors[2]["url"] != edgeAPI.URL || mirrors.Mirrors[2]["id"] != id {
		t.Fatalf("online mirror list via mirror: %v", mirrors)
	}
	fetch(t, mirror, "GET", "/api/mirror/snapshot", nil, 404)
	mirror.C.Mirror.DirectoryEnabled = false
	fetch(t, mirror, "GET", list, nil, 404)
	mirror.C.Mirror.DirectoryEnabled = true
	fetch(t, mirror, "POST", "/api/addUserAsVIP", M{"userID": "x"}, 403)
	exec(ctx, primary.db, `UPDATE private.mirror SET enabled=false WHERE id=$1`, id)
	remaining := parsed[struct{ Mirrors []M }](t, fetch(t, mirror, "GET", list, nil, 200))
	if len(remaining.Mirrors) != 2 || remaining.Mirrors[0]["url"] != mainAPI.URL || remaining.Mirrors[1]["url"] != "https://alias.example.org" {
		t.Fatal("expected only the two primary addresses after revocation")
	}
	if e := mirror.mirror.sync(ctx); e != upstreamError(401) {
		t.Fatalf("expected 401, got %v", e)
	}
	mirror.C.Mode = "production"
	if e := mirror.mirror.setup(); e != nil {
		t.Fatal(e)
	}
	mirror.C.Statistics.RollupEnabled = false
	fetch(t, mirror, "GET", "/api/communityStats", nil, 200)
	checkEmptyHistory(t, mirror)
}
func TestMirrorRollback(t *testing.T) {
	s := fixture(t)
	s.C.Mode = "production"
	s.C.Mirror.Enabled = true
	if e := s.mirror.init(); e != nil {
		t.Fatal(e)
	}
	ctx := context.Background()
	id := seed(t, s, "test")
	epoch := uuid()
	store(ctx, s.db, "replica", M{"epoch": epoch, "cursor": "9007199254740993", "includedTransactions": []string{}})
	payload := string(encode([]M{{"table": "public.sponsorTimes", "action": "VIEWS", "views": []M{{"uuid": id, "id": "25", "delta": "7"}}}, {"table": "private.segment_daily_stats", "action": "DELETE", "old": "{}"}}))
	if e := s.mirror.apply(ctx, epoch, "9007199254740994", "1", payload, sha(payload)); e == nil {
		t.Fatal("forbidden table")
	}
	if num(one(ctx, s.db, `SELECT views FROM "sponsorTimes" WHERE "UUID"=$1`, id)["views"]) != 0 {
		t.Fatal("partial transaction")
	}
	var saved M
	if e := json.Unmarshal(encode(state(ctx, s.db, "replica")), &saved); e != nil || saved["cursor"] != "9007199254740993" {
		t.Fatal(saved, e)
	}
}

func TestMirrorReceiptRollback(t *testing.T) {
	s := fixture(t)
	key := seed(t, s, "mirror-retry")
	node := uuid()
	view := operation{uuid(), "viewedVideoSponsorTime", time.Now().UnixMilli(), M{}, M{"UUID": key}, "192.0.2.5", "test"}
	raw := []json.RawMessage{encode(view)}
	exec(s.ctx, s.db, `ALTER TABLE private.statistics_view_receipts ADD CONSTRAINT fail_receipt CHECK(false) NOT VALID`)
	if err := guard(func() error { s.mirror.replay(s.ctx, node, raw, true); return nil }); err == nil {
		t.Fatal("expected receipt insertion to fail")
	}
	if num(one(s.ctx, s.db, `SELECT views FROM "sponsorTimes" WHERE "UUID"=$1`, key)["views"]) != 0 || one(s.ctx, s.db, `SELECT 1 FROM private.segment_daily_stats`) != nil {
		t.Fatal("counters committed without receipt")
	}
	exec(s.ctx, s.db, `ALTER TABLE private.statistics_view_receipts DROP CONSTRAINT fail_receipt`)
	for range 2 {
		if r := s.mirror.replay(s.ctx, node, raw, true); len(r) != 1 || r[0].Status != 200 {
			t.Fatal(r)
		}
	}
	if num(one(s.ctx, s.db, `SELECT views FROM "sponsorTimes" WHERE "UUID"=$1`, key)["views"]) != 1 {
		t.Fatal("failed retry deduplication")
	}
}

func TestMirrorConcurrentReceipts(t *testing.T) {
	s := fixture(t)
	node := uuid()
	key := seed(t, s, "parallel-replay")
	view := operation{uuid(), "viewedVideoSponsorTime", time.Now().UnixMilli(), M{}, M{"UUID": key}, "192.0.2.5", "test"}
	raw := []json.RawMessage{encode(view)}
	tx, err := s.db.Begin()
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()
	// An unrelated operation from the same node must not block this batch.
	exec(s.ctx, tx, `SELECT pg_advisory_xact_lock(hashtextextended($1,0))`, node+":"+uuid())
	var wg sync.WaitGroup
	for range 6 {
		wg.Go(func() {
			if err := guard(func() error {
				r := s.mirror.replay(s.ctx, node, raw, true)
				if len(r) != 1 || r[0].Status != 200 {
					t.Error(r)
				}
				return nil
			}); err != nil {
				t.Error(err)
			}
		})
	}
	wg.Wait()
	if num(one(s.ctx, s.db, `SELECT views FROM public."sponsorTimes" WHERE "UUID"=$1`, key)["views"]) != 1 {
		t.Fatal("duplicate count")
	}
	view.Agent = "changed"
	if s.mirror.replay(s.ctx, node, []json.RawMessage{encode(view)}, false)[0].Status != 409 {
		t.Fatal("cross-table receipt conflict missed")
	}
}

func TestMirrorChunkOffsets(t *testing.T) {
	const payload = "中😀x"
	for _, c := range []struct {
		off      int64
		want     string
		complete bool
	}{{0, "中", false}, {1, "😀", false}, {2, "", false}, {3, "x", true}, {4, "", false}} {
		part, next, done := mirrorChunk(payload, c.off, 2)
		if part != c.want || done != c.complete || part != "" && next != c.off+int64(utf16Length(part)) {
			t.Fatal(c, part, next, done)
		}
	}
}
