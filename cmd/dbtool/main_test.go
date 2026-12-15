package main

import (
	"bytes"
	"context"
	"errors"
	"io"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/lib/pq"
)

func TestParseArgs(t *testing.T) {
	for _, tc := range []struct {
		name string
		args []string
		want options
	}{
		{"merge", []string{"merge", "C:/backups/private backup.dump", "main_db", "bsb_cutover_merge", "Owner"}, options{mode: "merge", source: "C:/backups/private backup.dump", target: "main_db", stage: "bsb_cutover_merge", owner: "Owner"}},
		{"rollback", []string{"rollback", "main_db", "private_db", "bsb_cutover_rollback", "owner"}, options{mode: "rollback", source: "main_db", target: "private_db", stage: "bsb_cutover_rollback", owner: "owner"}},
		{"verify", []string{"verify", "source_db", "private", "target_db", "public"}, options{mode: "verify", source: "source_db", sourceSchema: "private", target: "target_db", targetSchema: "public"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got, err := parseArgs(tc.args)
			if err != nil || got != tc.want {
				t.Fatalf("parseArgs = %+v, %v; want %+v", got, err, tc.want)
			}
		})
	}
}

func TestParseArgsRejectsUnsafeOperations(t *testing.T) {
	for _, args := range [][]string{
		nil,
		{"merge", "backup.dump", "target", "bsb_cutover_stage"},
		{"merge", "backup.dump", "target", "bsb_cutover_stage", "owner", "extra"},
		{"drop", "source", "target", "bsb_cutover_stage", "owner"},
		{"merge", "", "target", "bsb_cutover_stage", "owner"},
		{"merge", "backup.dump", "target", "ordinary_database", "owner"},
		{"merge", "backup.dump", "target", "BSB_cutover_stage", "owner"},
		{"merge", "backup.dump", "bsb_cutover_stage", "bsb_cutover_stage", "owner"},
		{"rollback", "source", "source", "bsb_cutover_stage", "owner"},
		{"rollback", "bsb_cutover_stage", "target", "bsb_cutover_stage", "owner"},
		{"rollback", "postgres://remote/db", "target", "bsb_cutover_stage", "owner"},
		{"rollback", "source db", "target", "bsb_cutover_stage", "owner"},
		{"merge", "backup.dump", "target;DROP DATABASE main", "bsb_cutover_stage", "owner"},
		{"merge", "backup.dump", "target", "bsb_cutover_stage", `owner";DROP ROLE app;--`},
		{"merge", "backup.dump", strings.Repeat("a", 64), "bsb_cutover_stage", "owner"},
		{"verify", "source", "private", "host=remote dbname=target", "public"},
		{"verify", "source", "private;DROP SCHEMA public", "target", "public"},
		{"verify", "source", "private", "target", "public\x00ignored"},
		{"verify", "source", "private", "target", ""},
	} {
		t.Run(strings.Join(args, " "), func(t *testing.T) {
			if _, err := parseArgs(args); err == nil {
				t.Fatal("unsafe arguments were accepted")
			}
		})
	}
}

func TestIdentifierBoundaries(t *testing.T) {
	for _, name := range []string{"_", "User_123", strings.Repeat("a", 63)} {
		if err := validateIdentifier(name); err != nil {
			t.Errorf("valid identifier %q rejected: %v", name, err)
		}
	}
	for _, name := range []string{"", "1db", "db-name", "数据库", "name\n", strings.Repeat("a", 64)} {
		if err := validateIdentifier(name); err == nil {
			t.Errorf("invalid identifier %q accepted", name)
		}
	}
}

func TestDumpDetectionUsesMagicNotSuffix(t *testing.T) {
	dir := t.TempDir()
	for _, tc := range []struct {
		name, data string
		custom     bool
	}{
		{"archive.sql", "PGDMP\x01\x10\x00", true},
		{"legacy.dump", "-- PostgreSQL database dump\nSELECT 1;\n", false},
		{"short.dump", "PGDM", false},
		{"empty.dump", "", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			file := filepath.Join(dir, tc.name)
			if err := os.WriteFile(file, []byte(tc.data), 0600); err != nil {
				t.Fatal(err)
			}
			custom, err := isCustomDump(file)
			if err != nil || custom != tc.custom {
				t.Fatalf("isCustomDump = %v, %v; want %v", custom, err, tc.custom)
			}
		})
	}
	for _, file := range []string{dir, filepath.Join(dir, "missing.dump")} {
		if _, err := isCustomDump(file); err == nil {
			t.Errorf("non-file backup %q accepted", file)
		}
	}
}

func TestRestoreCommandsKeepTransactionsAndFailOnErrors(t *testing.T) {
	for _, tc := range []struct {
		name, contents, owner, binary string
		required                      []string
	}{
		{"archive", "PGDMP", "owner", "pg_restore", []string{"--exit-on-error", "--single-transaction", "--no-owner", "--no-acl", "--no-publications", "--no-subscriptions", "--role", "owner"}},
		{"archive without role", "PGDMP", "", "pg_restore", []string{"--exit-on-error", "--single-transaction", "--no-owner", "--no-acl"}},
		{"legacy SQL", "-- SQL\n", "owner", "psql", []string{"-X", "-v", "ON_ERROR_STOP=1", "--single-transaction", "-f"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			file := filepath.Join(t.TempDir(), "--backup ; name.dump")
			if err := os.WriteFile(file, []byte(tc.contents), 0600); err != nil {
				t.Fatal(err)
			}
			binary, args, err := restoreCommand(file, "target", tc.owner)
			if err != nil {
				t.Fatal(err)
			}
			if binary != tc.binary {
				t.Fatalf("binary = %q; want %q", binary, tc.binary)
			}
			for _, flag := range append(tc.required, "-d", "target") {
				if !slices.Contains(args, flag) {
					t.Errorf("missing restore option %q in %q", flag, args)
				}
			}
			for _, forbidden := range []string{"--clean", "-c", "--create", "-C", "--if-exists"} {
				if slices.Contains(args, forbidden) {
					t.Errorf("destructive restore option %q", forbidden)
				}
			}
			if !filepath.IsAbs(args[len(args)-1]) || args[len(args)-1] != file {
				t.Errorf("backup path not passed as one absolute argument: %q", args)
			}
			if binary == "pg_restore" && args[len(args)-2] != "--" {
				t.Error("archive path is not separated from options")
			}
			if (tc.owner == "" || binary == "psql") && slices.Contains(args, "--role") {
				t.Error("unexpected role override")
			}
		})
	}
}

func TestQueriesQuoteCatalogIdentifiers(t *testing.T) {
	// Catalog names are not limited to the simple identifiers accepted by the
	// CLI: quotes, dots and SQL-looking names must remain a single identifier.
	schema := `odd"schema`
	name := `x"; DROP SCHEMA public; --`
	qualified := `"odd""schema"."x""; DROP SCHEMA public; --"`
	checksum := tableChecksumQuery(schema, name)
	if !strings.HasSuffix(checksum, "FROM "+qualified+" t") {
		t.Fatalf("unsafe table qualification: %s", checksum)
	}
	sequence := sequenceStateQuery(schema, name)
	if sequence != "SELECT last_value::text, is_called FROM "+qualified {
		t.Fatalf("unsafe sequence qualification: %s", sequence)
	}
	for _, expression := range []string{"count(*)::text", "md5(row_to_json(t)::text),1,16", "md5(row_to_json(t)::text),17,16", "::bigint::numeric"} {
		if !strings.Contains(checksum, expression) {
			t.Errorf("checksum query is missing %q", expression)
		}
	}
}

func TestVerificationDetectsDataAndSequenceChanges(t *testing.T) {
	expected := databaseManifest{
		Tables: map[string]tableState{
			"data": {Count: "2", Hash1: "18446744073709551614", Hash2: "-18446744073709551616"},
		},
		Sequences: map[string]sequenceState{"data_id_seq": {LastValue: "9007199254740993", IsCalled: true}},
	}
	clone := func() databaseManifest {
		return databaseManifest{Tables: maps.Clone(expected.Tables), Sequences: maps.Clone(expected.Sequences)}
	}
	if err := compareManifests(expected, clone()); err != nil {
		t.Fatalf("equal manifests failed verification: %v", err)
	}
	for _, tc := range []struct {
		name   string
		change func(*databaseManifest)
	}{
		{"row count", func(m *databaseManifest) { s := m.Tables["data"]; s.Count = "3"; m.Tables["data"] = s }},
		{"same count different first hash", func(m *databaseManifest) {
			s := m.Tables["data"]
			s.Hash1 = "18446744073709551615"
			m.Tables["data"] = s
		}},
		{"same count different second hash", func(m *databaseManifest) { s := m.Tables["data"]; s.Hash2 = "0"; m.Tables["data"] = s }},
		{"missing table", func(m *databaseManifest) { delete(m.Tables, "data") }},
		{"extra table", func(m *databaseManifest) { m.Tables["extra"] = tableState{Count: "0", Hash1: "0", Hash2: "0"} }},
		{"sequence value", func(m *databaseManifest) {
			s := m.Sequences["data_id_seq"]
			s.LastValue = "9007199254740992"
			m.Sequences["data_id_seq"] = s
		}},
		{"sequence called state", func(m *databaseManifest) {
			s := m.Sequences["data_id_seq"]
			s.IsCalled = false
			m.Sequences["data_id_seq"] = s
		}},
		{"missing sequence", func(m *databaseManifest) { delete(m.Sequences, "data_id_seq") }},
		{"extra sequence", func(m *databaseManifest) { m.Sequences["extra_seq"] = sequenceState{LastValue: "1"} }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			actual := clone()
			tc.change(&actual)
			if err := compareManifests(expected, actual); err == nil {
				t.Fatal("changed manifest passed verification")
			}
		})
	}
}

func TestConnectionConfigPreservesPGEnvironment(t *testing.T) {
	// These tests only parse settings: they never open a database connection.
	for _, entry := range os.Environ() {
		key, _, _ := strings.Cut(entry, "=")
		if strings.HasPrefix(key, "PG") {
			t.Setenv(key, "") // Register cleanup before removing the variable.
			if err := os.Unsetenv(key); err != nil {
				t.Fatal(err)
			}
		}
	}
	t.Setenv("PGHOST", "127.0.0.1")
	t.Setenv("PGPORT", "6543")
	t.Setenv("PGUSER", "test_owner")
	t.Setenv("PGDATABASE", "ignored_database")
	t.Setenv("PGPASSFILE", filepath.Join(t.TempDir(), "pgpass"))
	t.Setenv("PGPASSWORD", "test_password")
	cfg, err := connectionConfig("selected_database")
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Database != "selected_database" || cfg.Host != "127.0.0.1" || cfg.Port != 6543 || cfg.User != "test_owner" {
		t.Fatal("database override or PG connection environment was lost")
	}
	if cfg.Passfile != os.Getenv("PGPASSFILE") || cfg.Password != "test_password" {
		t.Fatal("PG password settings were lost")
	}
	if cfg.SSLMode != pq.SSLModePrefer || cfg.ConnectTimeout != 10*time.Second {
		t.Fatal("unexpected default SSL mode or connection timeout")
	}
	t.Setenv("PGSSLMODE", "verify-full")
	t.Setenv("PGCONNECT_TIMEOUT", "7")
	cfg, err = connectionConfig("selected_database")
	if err != nil {
		t.Fatal(err)
	}
	if cfg.SSLMode != pq.SSLModeVerifyFull || cfg.ConnectTimeout != 7*time.Second {
		t.Fatal("explicit PG SSL mode or connection timeout was overridden")
	}
	if _, err := connectionConfig("db host=elsewhere"); err == nil {
		t.Fatal("connection string injection was accepted")
	}
}

func TestHelpAndCancellationDoNotConnect(t *testing.T) {
	for _, flag := range []string{"-h", "--help"} {
		var out bytes.Buffer
		if err := run(context.Background(), []string{flag}, &out, io.Discard); err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(out.String(), "dbtool merge") || !strings.Contains(out.String(), "PGMAINTENANCE_DB") {
			t.Fatal("help is missing operation or environment information")
		}
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if err := run(ctx, []string{"verify", "source", "private", "target", "public"}, io.Discard, io.Discard); !errors.Is(err, context.Canceled) {
		t.Fatalf("canceled run = %v; want context.Canceled", err)
	}
	if err := command(ctx, "dbtool-test-command-must-not-run", nil, io.Discard); !errors.Is(err, context.Canceled) {
		t.Fatalf("canceled command = %v; want context.Canceled", err)
	}
}
