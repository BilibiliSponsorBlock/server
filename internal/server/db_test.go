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
	c.UserCounterURL = ""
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
		for k, want := range map[string]string{"public": "47", "private": "22"} {
			v := one(ctx, db, "select value from "+k+".config where key='version'")
			if str(v, "value") != want {
				t.Fatal(v)
			}
		}
		db.Close()
	}
}

// v21 installs could already have a finished backfill, or an initial queue
// waiting for the first worker. Neither may lose its progress during upgrade.
func TestUpgradePrivate21(t *testing.T) {
	for _, ready := range []bool{true, false} {
		s := fixture(t)
		id := seed(t, s, "pre-upgrade")
		ctx := s.ctx
		exec(ctx, s.db, `ALTER TABLE private.statistics_rollup_state DROP COLUMN phase, DROP COLUMN page_cursor, DROP COLUMN seed_until;
            UPDATE private.config SET value='21' WHERE key='version'`)
		exec(ctx, s.db, `INSERT INTO private.statistics_rollup_state (id,identity,ready,generation) VALUES(true,'existing',$1,38)
            ON CONFLICT(id) DO UPDATE SET identity='existing',ready=$1,generation=38`, ready)
		if err := migrate(ctx, s.db, s.C); err != nil {
			t.Fatal(err)
		}
		state := one(ctx, s.db, `SELECT phase,generation,identity FROM private.statistics_rollup_state WHERE id`)
		phase := "drain"
		if ready {
			phase = "active"
		}
		if state["phase"] != phase || num(state["generation"]) != 38 || state["identity"] != "existing" {
			t.Fatal(state)
		}
		if one(ctx, s.db, `SELECT 1 FROM public."sponsorTimes" WHERE "UUID"=$1`, id) == nil {
			t.Fatal("missing original segment")
		}
	}
}
