// dbtool moves the legacy private database into or out of the private schema.
// Stop all writers before merge/rollback. Only restore trusted backups: plain
// SQL can execute arbitrary SQL and psql commands. Staging databases are retained.
package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"regexp"
	"strings"
	"syscall"
	"time"

	"github.com/lib/pq"
)

const usage = `Usage:
  dbtool merge PRIVATE_DUMP TARGET_DB STAGE_DB OWNER
  dbtool rollback SOURCE_DB NEW_PRIVATE_DB STAGE_DB OWNER
  dbtool verify SOURCE_DB SOURCE_SCHEMA TARGET_DB TARGET_SCHEMA

STAGE_DB must start with bsb_cutover_. Existing databases/schemas are never
replaced. Stop all writers before merge/rollback; staging databases are retained.
Only restore trusted backups. PGDMP archives use pg_restore; other files use psql.
PostgreSQL tools (pg_dump, pg_restore, psql) must be on PATH.
Connections use PostgreSQL environment variables (PGHOST, PGPORT, PGUSER,
PGSSLMODE, PGPASSFILE or PGPASSWORD) and the default password file (.pgpass).
PGMAINTENANCE_DB defaults to postgres. Use -h or --help to show this help.
`

var identifier = regexp.MustCompile(`^[a-zA-Z_][a-zA-Z0-9_]{0,62}$`)

type options struct {
	mode, source, target, stage, owner string
	sourceSchema, targetSchema         string
}

func validateIdentifier(name string) error {
	if !identifier.MatchString(name) {
		return fmt.Errorf("invalid identifier %q: use simple database, schema and role names, at most 63 characters", name)
	}
	return nil
}

func parseArgs(args []string) (options, error) {
	if len(args) != 5 {
		return options{}, errors.New(usage)
	}
	o := options{mode: args[0], source: args[1]}
	switch o.mode {
	case "verify":
		o.sourceSchema, o.target, o.targetSchema = args[2], args[3], args[4]
		for _, name := range args[1:] {
			if err := validateIdentifier(name); err != nil {
				return options{}, err
			}
		}
	case "merge", "rollback":
		o.target, o.stage, o.owner = args[2], args[3], args[4]
		for _, name := range []string{o.target, o.stage, o.owner} {
			if err := validateIdentifier(name); err != nil {
				return options{}, err
			}
		}
		if o.mode == "rollback" {
			if err := validateIdentifier(o.source); err != nil {
				return options{}, err
			}
		} else if o.source == "" {
			return options{}, errors.New("PRIVATE_DUMP must name a readable backup file")
		}
		if !strings.HasPrefix(o.stage, "bsb_cutover_") {
			return options{}, errors.New("STAGE_DB must start with bsb_cutover_")
		}
		if o.source == o.target || o.source == o.stage || o.target == o.stage {
			return options{}, errors.New("source, target and staging must be different")
		}
	default:
		return options{}, errors.New(usage)
	}
	return o, nil
}

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	err := run(ctx, os.Args[1:], os.Stdout, os.Stderr)
	stop()
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func run(ctx context.Context, args []string, stdout, stderr io.Writer) (err error) {
	if len(args) == 1 && (args[0] == "-h" || args[0] == "--help") {
		_, err = io.WriteString(stdout, usage)
		return err
	}
	o, err := parseArgs(args)
	if err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if o.mode == "verify" {
		return verify(ctx, o.source, o.sourceSchema, o.target, o.targetSchema, stdout)
	}

	if o.mode == "merge" {
		// Validate the input before creating a staging database.
		if _, err := isCustomDump(o.source); err != nil {
			return err
		}
		if err := absent(ctx, o.target, "private"); err != nil {
			return err
		}
	}
	dir, err := os.MkdirTemp("", "bsb-cutover-")
	if err != nil {
		return fmt.Errorf("create temporary archive directory: %w", err)
	}
	defer func() {
		if cleanupErr := os.RemoveAll(dir); cleanupErr != nil {
			err = errors.Join(err, fmt.Errorf("remove temporary archives: %w", cleanupErr))
		}
	}()
	archive := filepath.Join(dir, "schema.dump")

	if o.mode == "merge" {
		if err := fresh(ctx, o.stage, o.owner); err != nil {
			return err
		}
		fmt.Fprintf(stderr, "Staging database %s is retained for inspection.\n", o.stage)
		if err := restore(ctx, o.source, o.stage, "", stderr); err != nil {
			return err
		}
		if err := withDB(ctx, o.stage, func(db *sql.DB) error {
			var version string
			if err := db.QueryRowContext(ctx, "SELECT value FROM public.config WHERE key='version'").Scan(&version); err != nil {
				return fmt.Errorf("read private schema version: %w", err)
			}
			if version != "15" {
				return fmt.Errorf("expected private schema version 15, got %q", version)
			}
			_, err := db.ExecContext(ctx, "ALTER SCHEMA public RENAME TO private")
			return err
		}); err != nil {
			return err
		}
		if err := dump(ctx, o.stage, "private", archive, stderr); err != nil {
			return err
		}
		if err := restore(ctx, archive, o.target, o.owner, stderr); err != nil {
			return err
		}
		return verify(ctx, o.stage, "private", o.target, "private", stdout)
	}

	if err := dump(ctx, o.source, "private", archive, stderr); err != nil {
		return err
	}
	if err := fresh(ctx, o.stage, o.owner); err != nil {
		return err
	}
	fmt.Fprintf(stderr, "Staging database %s is retained for inspection.\n", o.stage)
	if err := restore(ctx, archive, o.stage, o.owner, stderr); err != nil {
		return err
	}
	if err := withDB(ctx, o.stage, func(db *sql.DB) error {
		// Only the empty public schema in our newly created database is dropped.
		// No CASCADE: an unexpected object must stop the operation.
		if _, err := db.ExecContext(ctx, "DROP SCHEMA public"); err != nil {
			return err
		}
		_, err := db.ExecContext(ctx, "ALTER SCHEMA private RENAME TO public")
		return err
	}); err != nil {
		return err
	}
	if err := dump(ctx, o.stage, "public", archive, stderr); err != nil {
		return err
	}
	if err := fresh(ctx, o.target, o.owner); err != nil {
		return err
	}
	if err := withDB(ctx, o.target, func(db *sql.DB) error {
		_, err := db.ExecContext(ctx, "DROP SCHEMA public")
		return err
	}); err != nil {
		return err
	}
	if err := restore(ctx, archive, o.target, o.owner, stderr); err != nil {
		return err
	}
	return verify(ctx, o.source, "private", o.target, "public", stdout)
}

func connectionConfig(database string) (pq.Config, error) {
	if err := validateIdentifier(database); err != nil {
		return pq.Config{}, err
	}
	// Set only the selected database. lib/pq reads the remaining PG environment,
	// service configuration and password file without exposing credentials.
	cfg, err := pq.NewConfig("dbname=" + database)
	if err != nil {
		return pq.Config{}, err
	}
	if cfg.ConnectTimeout == 0 {
		cfg.ConnectTimeout = 10 * time.Second
	}
	if cfg.SSLMode == "" {
		// Match PostgreSQL CLI tools' default while honoring configured SSL modes.
		cfg.SSLMode = pq.SSLModePrefer
	}
	return cfg, nil
}

func withDB(ctx context.Context, database string, fn func(*sql.DB) error) error {
	cfg, err := connectionConfig(database)
	if err != nil {
		return err
	}
	connector, err := pq.NewConnectorConfig(cfg)
	if err != nil {
		return err
	}
	db := sql.OpenDB(connector)
	defer db.Close()
	db.SetMaxOpenConns(1)
	if err := db.PingContext(ctx); err != nil {
		return fmt.Errorf("connect to %s: %w", database, err)
	}
	if err := fn(db); err != nil {
		return fmt.Errorf("database %s: %w", database, err)
	}
	return nil
}

func fresh(ctx context.Context, database, owner string) error {
	if err := validateIdentifier(database); err != nil {
		return err
	}
	if err := validateIdentifier(owner); err != nil {
		return err
	}
	maintenance := os.Getenv("PGMAINTENANCE_DB")
	if maintenance == "" {
		maintenance = "postgres"
	}
	return withDB(ctx, maintenance, func(db *sql.DB) error {
		// CREATE DATABASE deliberately fails when the name already exists.
		_, err := db.ExecContext(ctx, "CREATE DATABASE "+pq.QuoteIdentifier(database)+" OWNER "+pq.QuoteIdentifier(owner))
		return err
	})
}

func absent(ctx context.Context, database, schema string) error {
	return withDB(ctx, database, func(db *sql.DB) error {
		var exists bool
		if err := db.QueryRowContext(ctx, "SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname=$1)", schema).Scan(&exists); err != nil {
			return err
		}
		if exists {
			return fmt.Errorf("%s.%s already exists; refusing to overwrite", database, schema)
		}
		return nil
	})
}

func isCustomDump(file string) (bool, error) {
	f, err := os.Open(file)
	if err != nil {
		return false, fmt.Errorf("open backup: %w", err)
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return false, fmt.Errorf("inspect backup: %w", err)
	}
	if !info.Mode().IsRegular() {
		return false, errors.New("backup must be a regular file")
	}
	var magic [5]byte
	_, err = io.ReadFull(f, magic[:])
	if err != nil && !errors.Is(err, io.EOF) && !errors.Is(err, io.ErrUnexpectedEOF) {
		return false, fmt.Errorf("read backup header: %w", err)
	}
	return string(magic[:]) == "PGDMP", nil
}

func restoreCommand(file, database, owner string) (string, []string, error) {
	if err := validateIdentifier(database); err != nil {
		return "", nil, err
	}
	if owner != "" {
		if err := validateIdentifier(owner); err != nil {
			return "", nil, err
		}
	}
	custom, err := isCustomDump(file)
	if err != nil {
		return "", nil, err
	}
	file, err = filepath.Abs(file)
	if err != nil {
		return "", nil, err
	}
	if custom {
		args := []string{"--exit-on-error", "--single-transaction", "--no-owner", "--no-acl", "--no-publications", "--no-subscriptions"}
		if owner != "" {
			args = append(args, "--role", owner)
		}
		return "pg_restore", append(args, "-d", database, "--", file), nil
	}
	// Historical .dump files may contain SQL. They must be trusted, and the
	// original owner roles must exist on the server. Do not rewrite their SQL.
	return "psql", []string{"-X", "-v", "ON_ERROR_STOP=1", "--single-transaction", "-d", database, "-f", file}, nil
}

func command(ctx context.Context, binary string, args []string, stderr io.Writer) error {
	cmd := exec.CommandContext(ctx, binary, args...)
	cmd.Stderr = stderr
	// A nil stdin/stdout connects to the null device. PG tools inherit PG env.
	if err := cmd.Run(); err != nil {
		if ctx.Err() != nil {
			return fmt.Errorf("%s: %w", binary, ctx.Err())
		}
		return fmt.Errorf("%s failed: %w", binary, err)
	}
	return nil
}

func restore(ctx context.Context, file, database, owner string, stderr io.Writer) error {
	binary, args, err := restoreCommand(file, database, owner)
	if err != nil {
		return err
	}
	return command(ctx, binary, args, stderr)
}

func dump(ctx context.Context, database, schema, file string, stderr io.Writer) error {
	if err := validateIdentifier(database); err != nil {
		return err
	}
	if err := validateIdentifier(schema); err != nil {
		return err
	}
	// pg_dump --schema takes a pattern. Quoting preserves mixed-case names and
	// prevents pattern interpretation, just as quoting identifiers does in SQL.
	return command(ctx, "pg_dump", []string{"-Fc", "--no-publications", "--no-subscriptions", "--schema", pq.QuoteIdentifier(schema), "-d", database, "-f", file}, stderr)
}

type tableState struct {
	Count string `json:"count"`
	Hash1 string `json:"hash1"`
	Hash2 string `json:"hash2"`
}

type sequenceState struct {
	LastValue string `json:"last_value"`
	IsCalled  bool   `json:"is_called"`
}

type databaseManifest struct {
	Tables    map[string]tableState    `json:"tables"`
	Sequences map[string]sequenceState `json:"sequences"`
}

func tableChecksumQuery(schema, table string) string {
	// Aggregate both halves of every full-row MD5 as numeric values. This is
	// order independent, preserves duplicates, and never loads table rows into Go.
	return `SELECT count(*)::text,
		coalesce(sum(('x'||substr(md5(row_to_json(t)::text),1,16))::bit(64)::bigint::numeric),0)::text,
		coalesce(sum(('x'||substr(md5(row_to_json(t)::text),17,16))::bit(64)::bigint::numeric),0)::text
		FROM ` + pq.QuoteIdentifier(schema) + "." + pq.QuoteIdentifier(table) + " t"
}

func sequenceStateQuery(schema, sequence string) string {
	return "SELECT last_value::text, is_called FROM " + pq.QuoteIdentifier(schema) + "." + pq.QuoteIdentifier(sequence)
}

func queryNames(ctx context.Context, tx *sql.Tx, query, schema string) ([]string, error) {
	rows, err := tx.QueryContext(ctx, query, schema)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var names []string
	for rows.Next() {
		var name string
		if err := rows.Scan(&name); err != nil {
			return nil, err
		}
		names = append(names, name)
	}
	return names, rows.Err()
}

func manifest(ctx context.Context, database, schema string) (databaseManifest, error) {
	result := databaseManifest{Tables: make(map[string]tableState), Sequences: make(map[string]sequenceState)}
	err := withDB(ctx, database, func(db *sql.DB) error {
		tx, err := db.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelRepeatableRead, ReadOnly: true})
		if err != nil {
			return err
		}
		defer tx.Rollback()
		var exists bool
		if err := tx.QueryRowContext(ctx, "SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname=$1)", schema).Scan(&exists); err != nil {
			return err
		}
		if !exists {
			return fmt.Errorf("schema %s does not exist", schema)
		}
		// Normalize textual JSON values across databases with different defaults.
		if _, err := tx.ExecContext(ctx, "SET LOCAL TimeZone='UTC'; SET LOCAL IntervalStyle='postgres'; SET LOCAL extra_float_digits=3; SET LOCAL bytea_output='hex'"); err != nil {
			return err
		}
		tables, err := queryNames(ctx, tx, "SELECT tablename FROM pg_catalog.pg_tables WHERE schemaname=$1 ORDER BY tablename", schema)
		if err != nil {
			return err
		}
		for _, table := range tables {
			var state tableState
			if err := tx.QueryRowContext(ctx, tableChecksumQuery(schema, table)).Scan(&state.Count, &state.Hash1, &state.Hash2); err != nil {
				return fmt.Errorf("checksum table %s.%s: %w", schema, table, err)
			}
			result.Tables[table] = state
		}
		sequences, err := queryNames(ctx, tx, "SELECT sequencename FROM pg_catalog.pg_sequences WHERE schemaname=$1 ORDER BY sequencename", schema)
		if err != nil {
			return err
		}
		for _, sequence := range sequences {
			var state sequenceState
			if err := tx.QueryRowContext(ctx, sequenceStateQuery(schema, sequence)).Scan(&state.LastValue, &state.IsCalled); err != nil {
				return fmt.Errorf("read sequence %s.%s: %w", schema, sequence, err)
			}
			result.Sequences[sequence] = state
		}
		return tx.Commit()
	})
	return result, err
}

func compareManifests(expected, actual databaseManifest) error {
	if !maps.Equal(expected.Tables, actual.Tables) || !maps.Equal(expected.Sequences, actual.Sequences) {
		return errors.New("table data or sequence verification failed")
	}
	return nil
}

func verify(ctx context.Context, source, sourceSchema, target, targetSchema string, stdout io.Writer) error {
	expected, err := manifest(ctx, source, sourceSchema)
	if err != nil {
		return err
	}
	actual, err := manifest(ctx, target, targetSchema)
	if err != nil {
		return err
	}
	if err := compareManifests(expected, actual); err != nil {
		return err
	}
	report := struct {
		Verified     bool   `json:"verified"`
		Source       string `json:"source"`
		SourceSchema string `json:"sourceSchema"`
		Target       string `json:"target"`
		TargetSchema string `json:"targetSchema"`
		databaseManifest
	}{true, source, sourceSchema, target, targetSchema, actual}
	encoder := json.NewEncoder(stdout)
	encoder.SetIndent("", "  ")
	return encoder.Encode(report)
}
