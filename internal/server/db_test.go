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
		for k, want := range map[string]string{"public": "49", "private": "23"} {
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
	if one(ctx, s.db, `SELECT value FROM public.config WHERE key='version'`)["value"] != "49" {
		t.Fatal("public schema version was not updated")
	}
	q := request{Server: s, ctx: ctx, d: s.db}
	q.saveVideo(videoDetail{ID: "bv", Pages: []videoPage{{CID: "1", Part: "replacement"}, {CID: "2", Part: "补全标题"}, {CID: "3", Part: "新标题"}}})
	got := rows(ctx, s.db, `SELECT "partTitle",published FROM public."videoInfo" WHERE "videoID"='bv' ORDER BY cid`)
	if len(got) != 3 || got[0]["partTitle"] != "原始标题" || num(got[0]["published"]) != 1700000000000 || got[1]["partTitle"] != "补全标题" || got[2]["partTitle"] != "新标题" {
		t.Fatal(got)
	}
}

func TestUpgradePrivate22(t *testing.T) {
	s := fixture(t)
	ctx := s.ctx
	node, operation := uuid(), uuid()
	exec(ctx, s.db, `CREATE TABLE private.mirror_outbox (
		"position" bigint GENERATED ALWAYS AS IDENTITY,
		id uuid NOT NULL,
		payload text NOT NULL,
		PRIMARY KEY ("position")
	)`)
	exec(ctx, s.db, `INSERT INTO private.mirror_outbox(id,payload) VALUES($1,'queued')`, uuid())
	exec(ctx, s.db, `INSERT INTO private.mirror_operation_receipts(node_id,operation_id,digest,result) VALUES($1,$2,'digest','result')`, node, operation)
	exec(ctx, s.db, `DROP INDEX private.mirror_operation_receipts_created;
		DROP INDEX private.statistics_view_receipts_applied;
		UPDATE private.config SET value='22' WHERE key='version';
		ALTER TABLE private.config ADD CONSTRAINT block_upgrade CHECK (key <> 'version' OR value = '22')`)
	if err := migrate(ctx, s.db, s.C); err == nil || !strings.Contains(err.Error(), "block_upgrade") {
		t.Fatalf("expected private version update to fail, got %v", err)
	}
	if one(ctx, s.db, `SELECT payload FROM private.mirror_outbox`)["payload"] != "queued" {
		t.Fatal("failed migration lost outbox contents")
	}
	exec(ctx, s.db, `ALTER TABLE private.config DROP CONSTRAINT block_upgrade`)
	for range 2 {
		if err := migrate(ctx, s.db, s.C); err != nil {
			t.Fatal(err)
		}
	}
	if one(ctx, s.db, `SELECT to_regclass('private.mirror_outbox') IS NULL AS removed`)["removed"] != true {
		t.Fatal("legacy mirror_outbox was not removed")
	}
	if one(ctx, s.db, `SELECT to_regclass('private.mirror_operation_receipts_created') IS NOT NULL
		AND to_regclass('private.statistics_view_receipts_applied') IS NOT NULL AS ok`)["ok"] != true {
		t.Fatal("receipt retention indexes were not created")
	}
	if str(one(ctx, s.db, `SELECT value FROM private.config WHERE key='version'`), "value") != "23" {
		t.Fatal("private schema version was not updated")
	}
	if num(one(ctx, s.db, `SELECT count(*) n FROM private.mirror_operation_receipts WHERE node_id=$1 AND operation_id=$2`, node, operation)["n"]) != 1 {
		t.Fatal("migration removed an existing receipt")
	}
}

func TestUnsupportedSchema(t *testing.T) {
	s := fixture(t)
	for _, tc := range []struct{ public, private, invalid string }{
		{"46", "23", "public"}, {"47", "21", "private"}, {"50", "23", "public"}, {"47", "24", "private"},
	} {
		exec(s.ctx, s.db, `UPDATE public.config SET value=$1 WHERE key='version'`, tc.public)
		exec(s.ctx, s.db, `UPDATE private.config SET value=$1 WHERE key='version'`, tc.private)
		err := migrate(s.ctx, s.db, s.C)
		if err == nil || !strings.Contains(err.Error(), "unsupported "+tc.invalid+" schema") {
			t.Fatalf("%+v: %v", tc, err)
		}
	}
}

func TestUpgradePublic48(t *testing.T) {
	s := fixture(t)
	exec(s.ctx, s.db, `UPDATE public.config SET value='48' WHERE key='version';
 ALTER TABLE public."archivedSponsorTimes" ADD UNIQUE ("UUID");
 ALTER TABLE public.config ADD UNIQUE (key);
 ALTER TABLE public."userNames" ADD UNIQUE ("userID");
 ALTER TABLE public."sponsorTimes" ADD CONSTRAINT "sqlb_temp_table_19_UUID_key" UNIQUE ("UUID");
 CREATE INDEX "sponsorTimes_UUID" ON public."sponsorTimes" ("UUID");
 CREATE INDEX "userFeatures_userID" ON public."userFeatures" ("userID",feature);`)
	for range 2 {
		if err := migrate(s.ctx, s.db, s.C); err != nil {
			t.Fatal(err)
		}
	}
	for _, table := range []string{"archivedSponsorTimes", "config", "userNames", "sponsorTimes", "vipUsers", "shadowBannedUsers", "userFeatures"} {
		r := one(s.ctx, s.db, `SELECT count(*) AS n FROM pg_index i JOIN pg_index pk ON pk.indrelid=i.indrelid AND pk.indisprimary WHERE i.indrelid=to_regclass(format('public.%I',$1::text)) AND pk.indkey=i.indkey`, table)
		if num(r["n"]) != 1 {
			t.Fatalf("%s primary index copies: %v", table, r)
		}
	}
}
