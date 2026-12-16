package server

import (
	"compress/gzip"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/robfig/cron/v3"
	"io"
	"log/slog"
	"os"
	cmd "os/exec"
	"path/filepath"
	"slices"
	"strings"
	"time"
)

type manifest struct {
	ID        string         `json:"id"`
	Protocol  int            `json:"protocol"`
	Format    string         `json:"format"`
	Epoch     string         `json:"epoch"`
	Cursor    string         `json:"cursor"`
	Included  []string       `json:"includedTransactions"`
	Versions  schemaVersions `json:"versions"`
	CreatedAt string         `json:"createdAt"`
	SHA       string         `json:"sha256"`
	Bytes     int64          `json:"bytes"`
	Tables    map[string]M   `json:"tables"`
}

func (a manifest) valid() bool {
	if a.Protocol != 3 || a.Format != "sql-gzip" || !uuidPattern.MatchString(a.ID) || !uuidPattern.MatchString(a.Epoch) || a.Versions != versions() || a.Bytes <= 0 || len(a.Tables) != len(businessTables) {
		return false
	}
	for _, t := range businessTables {
		if a.Tables[t] == nil {
			return false
		}
	}
	return true
}
func manifestRow(ctx context.Context, d executor, table string) M {
	return one(ctx, d, `WITH records AS MATERIALIZED (SELECT md5(to_jsonb(t)::text) AS hash FROM `+tableName(table)+` t), numbered AS (SELECT hash,(row_number() OVER (ORDER BY hash)-1)/10000 AS block FROM records), blocks AS (SELECT block,md5(string_agg(hash,'' ORDER BY hash)) AS hash FROM numbered GROUP BY block) SELECT (SELECT count(*)::text FROM records) AS count, coalesce((SELECT jsonb_agg(hash ORDER BY block) FROM blocks),'[]'::jsonb) AS blocks`)
}
func fileHash(file string) (string, int64, error) {
	f, e := os.Open(file)
	if e != nil {
		return "", 0, e
	}
	defer f.Close()
	h := sha256.New()
	n, e := io.Copy(h, f)
	return hex.EncodeToString(h.Sum(nil)), n, e
}
func (m *mirrorService) dump(ctx context.Context, file, snap string, digest ...io.Writer) error {
	d := m.s.C.Postgres
	args := []string{"--format=custom", "--compress=gzip:1", "--no-owner", "--no-acl", "--no-publications", "--no-subscriptions"}
	if snap != "" {
		args = append(args, "--snapshot="+snap)
	}
	proc := cmd.CommandContext(ctx, "pg_dump", args...)
	proc.Env = append(os.Environ(), "PGHOST="+d.Host, "PGPORT="+text(d.Port), "PGUSER="+d.User, "PGPASSWORD="+d.Password, "PGDATABASE="+d.DB, "PGSSLMODE="+d.SSLMode, "PGCONNECT_TIMEOUT=15", "PGOPTIONS=-c timezone=UTC")
	f, e := os.CreateTemp(filepath.Dir(file), ".backup-")
	if e != nil {
		return e
	}
	defer os.Remove(f.Name())
	proc.Stdout = io.MultiWriter(append([]io.Writer{f}, digest...)...)
	e = proc.Run()
	ce := f.Close()
	if e != nil {
		return e
	}
	if ce != nil {
		return ce
	}
	return os.Rename(f.Name(), file)
}
func derive(ctx context.Context, archive, dest string) error {
	toc, e := cmd.CommandContext(ctx, "pg_restore", "--list", archive).Output()
	if e != nil {
		return e
	}
	var lines []string
	seen := map[string]bool{}
	for _, line := range strings.Split(string(toc), "\n") {
		a := strings.Fields(line)
		if len(a) < 7 || a[3] != "TABLE" || a[4] != "DATA" {
			continue
		}
		name := a[5] + "." + a[6]
		if !slices.Contains(businessTables, name) {
			continue
		}
		if seen[name] {
			return errors.New("duplicate backup table")
		}
		seen[name] = true
		lines = append(lines, line)
	}
	if len(lines) != len(businessTables) {
		return errors.New("incomplete backup table list")
	}
	list := archive + ".toc"
	if e = os.WriteFile(list, []byte(strings.Join(lines, "\n")+"\n"), 0600); e != nil {
		return e
	}
	defer os.Remove(list)
	f, e := os.OpenFile(dest, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if e != nil {
		return e
	}
	gz, _ := gzip.NewWriterLevel(f, 1)
	proc := cmd.CommandContext(ctx, "pg_restore", "--data-only", "--no-owner", "--no-acl", "--use-list="+list, "--file=-", archive)
	proc.Stdout = gz
	return errors.Join(proc.Run(), gz.Close(), f.Close())
}
func ManualBackup(c Config) error {
	if c.Mode == "mirror" {
		return errors.New("full backup requires a primary")
	}
	if c.Mode != "production" {
		c.Mirror.Enabled = false
	}
	if !c.Mirror.Enabled {
		c.DumpDatabase.Enabled = true
	}
	if err := c.Validate(); err != nil {
		return err
	}
	db, err := openPool(c.Postgres, false)
	if err != nil {
		return err
	}
	defer db.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Hour)
	defer cancel()
	m := mirrorService{s: &Server{C: c, db: db}}
	if c.Mirror.Enabled {
		err = guard(func() error {
			m.node.ID = text(state(ctx, db, "nodeID"))
			if !uuidPattern.MatchString(m.node.ID) || !uuidPattern.MatchString(text(state(ctx, db, "epoch"))) || state(ctx, db, "lastRole") != "primary" {
				return errors.New("initialize the primary first")
			}
			return nil
		})
		if err != nil {
			return err
		}
	}
	return m.backup(ctx)
}

type backupJob struct {
	State      string `json:"state"`
	Started    string `json:"started,omitempty"`
	Finished   string `json:"finished,omitempty"`
	SnapshotID string `json:"snapshotID,omitempty"`
}

func (m *mirrorService) scheduleBackup() { m.startBackup(false) }

// The job belongs to the server, not the HTTP request that started it.
// Scheduled, startup, truncate and admin requests all share this gate.
func (m *mirrorService) startBackup(manual bool) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	if !m.backingUp.CompareAndSwap(false, true) {
		return false
	}
	m.backupJob = backupJob{State: "running", Started: iso(time.Now().UnixMilli())}
	m.s.run(func() {
		defer m.backingUp.Store(false)
		err := m.backup(m.s.ctx)
		m.mu.Lock()
		switch {
		case err == nil:
			m.backupJob.State = "done"
		case errors.Is(err, errBackupCleanup):
			m.backupJob.State = "cleanupFailed"
		case m.backupJob.SnapshotID != "":
			m.backupJob.State = "partial"
		default:
			m.backupJob.State = "failed"
		}
		m.backupJob.Finished = iso(time.Now().UnixMilli())
		m.mu.Unlock()
		if err != nil {
			if manual {
				slog.Error("admin backup failed", "error", err)
				return
			}
			m.failed(err)
			select {
			case <-m.s.ctx.Done():
			case <-time.After(30 * time.Second):
			}
		}
	})
	return true
}

func (m *mirrorService) backup(ctx context.Context) error {
	var archive, archiveDir, snapshotID string
	err := guard(func() error {
		d := m.s.C.DumpDatabase
		c := m.s.C.Mirror
		root := ""
		if c.Enabled {
			root = c.BackupDirectory
			if e := os.MkdirAll(root, 0700); e != nil {
				return e
			}
		}
		dir, e := os.MkdirTemp(root, ".building-")
		must(e)
		defer os.RemoveAll(dir)
		file := filepath.Join(dir, "internal.dump")
		if c.Enabled {
			conn, e := m.s.db.Conn(ctx)
			must(e)
			defer conn.Close()
			if one(ctx, conn, "SELECT pg_try_advisory_lock(76143003) AS locked")["locked"] != true {
				return errors.New("another snapshot is in progress")
			}
			defer conn.ExecContext(context.Background(), "SELECT pg_advisory_unlock(76143003)")
			exec(ctx, conn, "SELECT pg_advisory_lock(76143001)")
			defer conn.ExecContext(context.Background(), "SELECT pg_advisory_unlock(76143001)")
			if state(ctx, conn, "requiresSnapshot") == true {
				store(ctx, conn, "epoch", uuid())
			}
			tx, e := conn.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelRepeatableRead, ReadOnly: true})
			must(e)
			defer tx.Rollback()
			// Manual backups can run before the primary has migrated and restarted.
			var actual schemaVersions
			must(tx.QueryRowContext(ctx, `SELECT (SELECT value FROM public.config WHERE key='version'),
				(SELECT value FROM private.config WHERE key='version')`).Scan(&actual.Public, &actual.Private))
			if actual != versions() || state(ctx, tx, "captureDisabled") == true {
				return errors.New("initialize the primary on the current schema before creating a mirror snapshot")
			}
			snap := manifest{ID: uuid(), Protocol: 3, Format: "sql-gzip", Epoch: text(state(ctx, tx, "epoch")), Cursor: text(sequence(state(ctx, tx, "published"))), Versions: versions(), CreatedAt: iso(time.Now().UnixMilli()), Tables: map[string]M{}, Included: []string{}}
			for _, r := range rows(ctx, tx, "SELECT DISTINCT transaction_id FROM private.mirror_capture") {
				snap.Included = append(snap.Included, str(r, "transaction_id"))
			}
			export := str(one(ctx, tx, "SELECT pg_export_snapshot() AS snap"), "snap")
			dumpHash := sha256.New()
			must(m.dump(ctx, file, export, dumpHash))
			for _, t := range businessTables {
				snap.Tables[t] = manifestRow(ctx, tx, t)
			}
			must(tx.Commit())
			dest := filepath.Join(dir, "business.sql.gz")
			must(derive(ctx, file, dest))
			snap.SHA, snap.Bytes, e = fileHash(dest)
			must(e)
			must(os.WriteFile(filepath.Join(dir, "manifest.json"), encode(snap), 0600))
			target := filepath.Join(root, snap.ID)
			must(os.Rename(dir, target))
			file = filepath.Join(target, "internal.dump")
			publish, e := conn.BeginTx(ctx, nil)
			must(e)
			defer publish.Rollback()
			store(ctx, publish, "snapshot", snap)
			store(ctx, publish, "requiresSnapshot", false)
			m.recordSnapshot(ctx, publish, snap, hex.EncodeToString(dumpHash.Sum(nil)))
			must(publish.Commit())
			snapshotID = snap.ID
			if m.backingUp.Load() {
				m.mu.Lock()
				m.backupJob.SnapshotID = snap.ID
				if d.Enabled {
					m.backupJob.State = "uploading"
				}
				m.mu.Unlock()
			}
			if err := m.pruneSnapshots(ctx, conn, time.Now()); err != nil {
				slog.Warn("snapshot retention skipped", "error", err)
			}
		} else {
			must(m.dump(ctx, file, ""))
		}
		if d.Enabled {
			archiveDir, e = os.MkdirTemp("", "bsb-backup-")
			must(e)
			out := filepath.Join(archiveDir, "database-"+time.Now().UTC().Format("2006-01-02T15-04-05.000Z")+"-"+uuid()+".dump")
			if e := os.Link(file, out); e != nil {
				from, e := os.Open(file)
				must(e)
				defer from.Close()
				to, e := os.CreateTemp(archiveDir, ".export-")
				must(e)
				defer os.Remove(to.Name())
				_, e = io.Copy(to, from)
				must(errors.Join(e, to.Close()))
				must(os.Rename(to.Name(), out))
			}
			archive = out
		}
		return nil
	})
	// The upload runs outside both advisory locks. Update only this snapshot's
	// private retention record, even if a newer snapshot has since been published.
	uploadState := "failed"
	if snapshotID != "" && m.s.C.DumpDatabase.Enabled {
		defer func() {
			_, e := m.s.db.ExecContext(ctx, `UPDATE private.mirror_state SET value=jsonb_set(value,'{s3}',to_jsonb($1::text))
				WHERE key=$2 AND value->>'owner'=$3`, uploadState, managedPrefix+snapshotID, m.node.ID)
			if e != nil {
				slog.Warn("cannot record snapshot upload result", "id", snapshotID, "error", e)
			}
		}()
	}
	if err != nil {
		if archiveDir != "" {
			err = errors.Join(err, os.RemoveAll(archiveDir))
		}
		return err
	}
	if archive == "" {
		return nil
	}
	err = m.s.C.DumpDatabase.S3Upload.uploadBackup(ctx, archive)
	if err != nil && !errors.Is(err, errBackupCleanup) {
		return fmt.Errorf("%w; local backup path: %s", err, archive)
	}
	uploadState = "uploaded"
	if err != nil {
		return err
	}
	if err := os.RemoveAll(archiveDir); err != nil {
		return fmt.Errorf("%w: %w", errBackupCleanup, err)
	}
	return nil
}
func (s *Server) background() error {
	c := s.C
	m := s.mirror
	if c.Mode == "mirror" {
		if c.Postgres.Max < 2 {
			return errors.New("mirror needs two database connections")
		}
		s.run(m.syncLoop)
		s.run(m.forwardLoop)
		return nil
	}
	if c.Mode != "production" {
		return nil
	}
	jobs := cron.New(cron.WithLocation(shanghai), cron.WithChain(cron.SkipIfStillRunning(cron.DefaultLogger)))
	if c.Mirror.Enabled || c.Crons.Enabled && c.DumpDatabase.Enabled {
		schedule := c.DumpDatabase.Schedule
		if c.Mirror.Enabled {
			schedule = c.Mirror.BackupSchedule
		}
		if _, e := jobs.AddFunc(schedule, m.scheduleBackup); e != nil {
			return e
		}
	}
	if c.Crons.Enabled {
		if _, e := jobs.AddFunc("0 5 * * 0", s.refreshCID); e != nil {
			return e
		}
	}
	s.run(func() { jobs.Start(); <-s.ctx.Done(); <-jobs.Stop().Done() })
	if c.Mirror.Enabled {
		s.run(m.publisher)
		if c.Mirror.BackupOnStartup {
			s.run(func() {
				var snap manifest
				e := guard(func() error { return json.Unmarshal(encode(state(s.ctx, s.db, "snapshot")), &snap) })
				if e != nil {
					slog.Warn("no snapshot")
				}
				_, err := os.Stat(filepath.Join(c.Mirror.BackupDirectory, snap.ID, "business.sql.gz"))
				if !snap.valid() || err != nil {
					m.scheduleBackup()
				}
			})
		}
	}
	s.run(m.receiptCleanupLoop)
	return nil
}
