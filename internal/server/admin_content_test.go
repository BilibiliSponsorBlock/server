package server

import (
	"encoding/json"
	"net/url"
	"strings"
	"testing"
)

func TestAdminContentPermissions(t *testing.T) {
	q := &request{Server: &Server{C: Config{Mode: "mirror"}}}
	for _, handler := range []func() result{q.adminUsers, q.adminUser, q.adminSegment} {
		if r := handler(); r.code != 403 {
			t.Fatal(r)
		}
	}
	q.query = url.Values{"filter": {"hidden"}}
	if r := q.adminVideos(); r.code != 403 {
		t.Fatal(r)
	}
}

func TestAdminContentValidation(t *testing.T) {
	q := &request{Server: &Server{}}
	for _, params := range []url.Values{
		{"page": {"0"}}, {"page": {"501"}}, {"limit": {"51"}}, {"limit": {"-1"}},
		{"q": {"a", "b"}}, {"q": {"\x00"}}, {"q": {strings.Repeat("字", 129)}}, {"filter": {"'"}},
	} {
		q.query = params
		if q.adminUsers().code != 400 || q.adminVideos().code != 400 {
			t.Fatal(params)
		}
	}
	q.query = nil
	id := sha("test")
	for _, body := range []M{
		{"UUID": id, "field": "hidden", "enabled": true},
		{"UUID": id + "7", "field": "hidden", "enabled": json.Number("1")},
		{"UUID": id + "7", "field": "votes", "enabled": true},
		{"UUID": id + "7", "field": "locked", "enabled": true, "hidden": false},
	} {
		q.body = body
		if r := q.adminSegment(); r.code != 400 {
			t.Fatal(body, r)
		}
	}
	for _, body := range []M{
		{"userID": "raw-user-id", "field": "vip", "enabled": true},
		{"userID": id, "field": "vip", "enabled": "false"},
		{"userID": id, "field": "vip", "enabled": true, "includeExisting": true},
		{"userID": id, "field": "shadowBanned", "enabled": true, "includeExisting": nil},
		{"userID": id, "field": "admin", "enabled": true},
	} {
		q.body = body
		if r := q.adminUser(); r.code != 400 {
			t.Fatal(body, r)
		}
	}
}

func TestAdminContentChanges(t *testing.T) {
	s := fixture(t)
	s.C.Mode = "production"
	s.C.Mirror.Enabled = true
	if err := s.mirror.init(); err != nil {
		t.Fatal(err)
	}
	video := "BV1234567890"
	key := seed(t, s, video)
	owner := hash("owner", 5000)
	exec(s.ctx, s.db, `INSERT INTO "videoInfo" ("videoID",cid,"channelID",title,part,published) VALUES ($1,'1','1','分集 100%',1,0),($1,'2','1','其他分集',2,0)`, video)
	newRequest := func(body M) *request { return &request{Server: s, ctx: s.ctx, d: s.db, body: body} }
	list := func(route string, mirror bool, params url.Values) []M {
		t.Helper()
		q := newRequest(nil)
		q.query = params
		if mirror {
			q.Server = &Server{C: Config{Mode: "mirror"}}
		}
		handler := q.adminVideos
		if route == "users" {
			handler = q.adminUsers
		}
		r := handler()
		if r.code != 200 {
			t.Fatal(r)
		}
		return r.body.(M)["items"].([]M)
	}
	for _, term := range []string{"", video, key, "100%"} {
		items := list("videos", true, url.Values{"q": {term}})
		if len(items) != 1 || items[0]["UUID"] != key || items[0]["title"] != "分集 100%" || num(items[0]["endTime"]) != 5 {
			t.Fatal(term, items)
		}
		for _, k := range []string{"userID", "userAgent", "hidden", "shadowHidden", "timeSubmitted", "views", "hashedIP"} {
			if _, present := items[0][k]; present {
				t.Fatalf("unexpected mirror field %s", k)
			}
		}
	}
	if len(list("videos", false, url.Values{"q": {"其他分集"}})) != 0 {
		t.Fatal("matched unrelated CID")
	}
	if r := newRequest(M{"UUID": sha("absent") + "7", "field": "hidden", "enabled": true}).adminSegment(); r.code != 404 {
		t.Fatal(r)
	}
	visible := func(want bool) {
		t.Helper()
		got := fetch(t, s, "GET", "/api/skipSegments?videoID="+video, nil, 200)
		if strings.Contains(got, key) != want || (len(list("videos", true, nil)) == 1) != want {
			t.Fatal(want, got)
		}
	}
	exec(s.ctx, s.db, `INSERT INTO "unlistedVideos" ("videoID",year,views,"channelID","timeSubmitted") VALUES ($1,'2025','0','1',1)`, video)
	if len(list("videos", true, url.Values{"q": {key}})) != 0 {
		t.Fatal("mirror exposed an unlisted video")
	}
	exec(s.ctx, s.db, `DELETE FROM "unlistedVideos" WHERE "videoID"=$1`, video)
	exec(s.ctx, s.db, `UPDATE "sponsorTimes" SET votes=-2 WHERE "UUID"=$1`, key)
	if len(list("videos", true, nil)) != 0 || len(list("videos", false, url.Values{"filter": {"hidden"}})) != 1 {
		t.Fatal("incorrect low-vote visibility")
	}
	exec(s.ctx, s.db, `UPDATE "sponsorTimes" SET votes=1 WHERE "UUID"=$1`, key)
	exec(s.ctx, s.db, `DELETE FROM private.mirror_capture`)
	visible(true)
	for _, field := range []string{"hidden", "locked"} {
		for _, enabled := range []bool{true, false} {
			if r := newRequest(M{"UUID": key, "field": field, "enabled": enabled}).adminSegment(); r.code != 200 {
				t.Fatal(r)
			}
			items := list("videos", false, nil)
			if len(items) != 1 || items[0][field] != enabled {
				t.Fatal(items)
			}
			visible(field != "hidden" || !enabled)
		}
	}
	if r := newRequest(M{"userID": sha("absent"), "field": "vip", "enabled": true}).adminUser(); r.code != 404 {
		t.Fatal(r)
	}
	if items := list("users", false, nil); len(items) != 1 || items[0]["userID"] != owner || num(items[0]["submissions"]) != 1 {
		t.Fatal(items)
	}
	exec(s.ctx, s.db, `INSERT INTO "userNames" ("userID","userName") VALUES ($1,'Test_用户'),($2,'Testa用户')`, owner, sha("other"))
	first := list("users", false, url.Values{"limit": {"1"}})
	second := list("users", false, url.Values{"limit": {"1"}, "page": {"2"}})
	if len(first) != 1 || len(second) != 1 || first[0]["userID"] == second[0]["userID"] {
		t.Fatal(first, second)
	}
	for _, field := range []string{"vip", "shadowBanned"} {
		for _, enabled := range []bool{true, false} {
			if r := newRequest(M{"userID": owner, "field": field, "enabled": enabled}).adminUser(); r.code != 200 {
				t.Fatal(r)
			}
			for _, term := range []string{owner, "test_"} {
				items := list("users", false, url.Values{"q": {term}})
				if len(items) != 1 || items[0][field] != enabled || items[0]["userID"] != owner {
					t.Fatal(term, items)
				}
				if got := list("users", false, url.Values{"q": {term}, "filter": {field}}); (len(got) == 1) != enabled {
					t.Fatal(got)
				}
			}
			visible(field != "shadowBanned" || !enabled)
		}
	}
	for _, name := range []string{"public.sponsorTimes", "public.vipUsers", "public.shadowBannedUsers"} {
		if one(s.ctx, s.db, `SELECT 1 FROM private.mirror_capture WHERE table_name=$1 AND action IN ('UPDATE','INSERT') LIMIT 1`, name) == nil {
			t.Fatal("missing replication change", name)
		}
	}

	exec(s.ctx, s.db, `INSERT INTO "sponsorTimes" ("videoID",cid,"startTime","endTime",votes,"UUID","userID","timeSubmitted",views,category,"shadowHidden")
		SELECT $1,'1',1,5,1,lpad(i::text,65,'0'),$2,1,0,'sponsor',0 FROM generate_series(1,500) i`, video, owner)
	ban := M{"userID": owner, "field": "shadowBanned", "enabled": true}
	if r := newRequest(ban).adminUser(); r.code != 409 || newRequest(nil).banned(owner, "") {
		t.Fatal("oversized shadow update did not roll back", r)
	}
	ban["includeExisting"] = false
	if r := newRequest(ban).adminUser(); r.code != 200 || !newRequest(nil).banned(owner, "") {
		t.Fatal("failed to apply future-only shadow ban", r)
	}
	if one(s.ctx, s.db, `SELECT 1 FROM "sponsorTimes" WHERE "shadowHidden"<>0 LIMIT 1`) != nil {
		t.Fatal("future-only ban changed existing submissions")
	}
}
