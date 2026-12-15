package server

import (
	"context"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

func testConfig(t *testing.T) Config {
	t.Helper()
	if os.Getenv("BSB_GO_TEST") != "1" {
		t.Skip("requires isolated PostgreSQL and Redis")
	}
	c, e := Load("../../config/ci.json5")
	if e != nil {
		t.Fatal(e)
	}
	d := &c.Postgres
	if !net.ParseIP(d.Host).IsLoopback() || !strings.HasPrefix(d.DB, "bsb_test_") || !net.ParseIP(c.Redis.Socket.Host).IsLoopback() {
		t.Fatal("test requires loopback fixtures")
	}
	d.SSLMode = "disable"
	d.DB = "bsb_test_native_" + strconv.Itoa(os.Getpid())
	c.SchemaFolder = filepath.Join("..", "..", "databases")
	c.Redis.Database = 9
	c.Mirror.StateDirectory = t.TempDir()
	c.Mirror.BackupDirectory = t.TempDir()
	c.Mode = "test"
	c.Mirror.Enabled = false
	c.RedisRateLimit = false
	return c
}
func TestSchema(t *testing.T) {
	c := testConfig(t)
	ctx := context.Background()
	for range 2 {
		db, e := connect(ctx, c)
		if e != nil {
			t.Fatal(e)
		}
		for k, want := range map[string]string{"public": "48", "private": "22"} {
			v := one(ctx, db, "select value from "+k+".config where key='version'")
			if str(v, "value") != want {
				t.Fatal(v)
			}
		}
		db.Close()
	}
}

func TestUpgradePublic47(t *testing.T) {
	s := fixture(t)
	ctx := s.ctx
	exec(ctx, s.db, `ALTER TABLE public."videoInfo" RENAME COLUMN "partTitle" TO "partTitile";
		UPDATE public.config SET value='47' WHERE key='version';
		INSERT INTO public."videoInfo" ("videoID",cid,"channelID",title,part,"partTitile",published)
		VALUES ('bv','1','owner','video',1,'原始标题',1700000000000), ('bv','2','owner','video',2,NULL,1700000000000)`)
	store(ctx, s.db, "captureDisabled", false)
	store(ctx, s.db, "replica", M{"ready": true})
	store(ctx, s.db, "snapshot", M{"id": uuid()})

	// Fail the last statement after the rename and replication state changes.
	exec(ctx, s.db, `ALTER TABLE public.config ADD CONSTRAINT block_upgrade CHECK (key <> 'version' OR value = '47')`)
	if err := migrate(ctx, s.db, s.C); err == nil || !strings.Contains(err.Error(), "block_upgrade") {
		t.Fatalf("expected version update to fail, got %v", err)
	}
	if state(ctx, s.db, "captureDisabled") != false || state(ctx, s.db, "snapshot") == nil || state(ctx, s.db, "replica") == nil {
		t.Fatal("failed migration changed replication state")
	}
	exec(ctx, s.db, `ALTER TABLE public.config DROP CONSTRAINT block_upgrade`)
	for range 2 {
		if err := migrate(ctx, s.db, s.C); err != nil {
			t.Fatal(err)
		}
	}
	if state(ctx, s.db, "captureDisabled") != true || state(ctx, s.db, "replica") != nil || state(ctx, s.db, "snapshot") != nil {
		t.Fatal("pre-upgrade replication state survived")
	}
	if one(ctx, s.db, `SELECT value FROM public.config WHERE key='version'`)["value"] != "48" {
		t.Fatal("public schema version was not updated")
	}
	q := request{Server: s, ctx: ctx, d: s.db}
	q.saveVideo(videoDetail{ID: "bv", Pages: []videoPage{{CID: "1", Part: "replacement"}, {CID: "2", Part: "补全标题"}, {CID: "3", Part: "新标题"}}})
	got := rows(ctx, s.db, `SELECT "partTitle",published FROM public."videoInfo" WHERE "videoID"='bv' ORDER BY cid`)
	if len(got) != 3 || got[0]["partTitle"] != "原始标题" || num(got[0]["published"]) != 1700000000000 || got[1]["partTitle"] != "补全标题" || got[2]["partTitle"] != "新标题" {
		t.Fatal(got)
	}
}

func TestUnsupportedSchema(t *testing.T) {
	s := fixture(t)
	for _, tc := range []struct{ public, private, invalid string }{
		{"46", "22", "public"}, {"47", "21", "private"}, {"49", "22", "public"}, {"47", "23", "private"},
	} {
		exec(s.ctx, s.db, `UPDATE public.config SET value=$1 WHERE key='version'`, tc.public)
		exec(s.ctx, s.db, `UPDATE private.config SET value=$1 WHERE key='version'`, tc.private)
		err := migrate(s.ctx, s.db, s.C)
		if err == nil || !strings.Contains(err.Error(), "unsupported "+tc.invalid+" schema") {
			t.Fatalf("%+v: %v", tc, err)
		}
	}
}
