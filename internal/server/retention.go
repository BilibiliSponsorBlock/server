package server

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"log/slog"
	"os"
	"time"
)

const managedPrefix = "go.snapshot."

const (
	// Keep receipts beyond the 30-day replay window and its allowed clock skew.
	minReceiptRetentionDays = mirrorReplayDays + 1
	receiptCleanupBatch     = 1000
	receiptCleanupBatches   = 10
)

// cleanupReceipts removes expired idempotency receipts in bounded batches.
// It runs only on the primary; mirror_operation_receipts deletes replicate normally.
func (m *mirrorService) cleanupReceipts(ctx context.Context, now time.Time) error {
	return guard(func() error {
		cutoff := now.UTC().AddDate(0, 0, -m.s.C.Mirror.ReceiptDays)
		for _, target := range []struct{ table, timestamp string }{
			{"private.mirror_operation_receipts", "created_at"},
			{"private.statistics_view_receipts", "applied_at"},
		} {
			query := `WITH expired AS (
				SELECT node_id, operation_id FROM ` + target.table + `
				WHERE ` + target.timestamp + ` < $1 ORDER BY ` + target.timestamp + `
				LIMIT $2 FOR UPDATE SKIP LOCKED
			)
			DELETE FROM ` + target.table + ` AS r USING expired AS e
			WHERE r.node_id=e.node_id AND r.operation_id=e.operation_id`
			for range receiptCleanupBatches {
				if exec(ctx, m.s.db, query, cutoff, receiptCleanupBatch) < receiptCleanupBatch {
					break
				}
			}
		}
		return nil
	})
}

func (m *mirrorService) receiptCleanupLoop() {
	ctx := m.s.ctx
	ticker := time.NewTicker(time.Minute)
	defer ticker.Stop()
	for {
		if err := m.cleanupReceipts(ctx, time.Now()); err != nil && ctx.Err() == nil {
			slog.Warn("mirror receipt retention failed", "error", err)
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

// Only track complete artifacts created by this node. Never discover removal
// candidates by scanning backup directories or by their modification times.
func (m *mirrorService) recordSnapshot(ctx context.Context, db executor, snap manifest, dumpHash string) {
	s3 := "disabled"
	if m.s.C.DumpDatabase.Enabled {
		// An interrupted upload must not be reported as successful after restart.
		s3 = "unknown"
	}
	store(ctx, db, managedPrefix+snap.ID, M{"id": snap.ID, "owner": m.node.ID, "created": snap.CreatedAt, "cursor": snap.Cursor, "s3": s3,
		"internal.dump": dumpHash, "manifest.json": sha(string(encode(snap))), "business.sql.gz": snap.SHA})
}

func (m *mirrorService) pruneSnapshots(ctx context.Context, db executor, now time.Time) error {
	cfg := m.s.C.Mirror
	if !cfg.CleanupManagedBackups || !uuidPattern.MatchString(m.node.ID) {
		return nil
	}
	current, _ := state(ctx, db, "snapshot").(M)
	if !uuidPattern.MatchString(str(current, "id")) {
		return errors.New("no current snapshot")
	}
	root, err := os.OpenRoot(cfg.BackupDirectory)
	if err != nil {
		return err
	}
	defer root.Close()
	for _, r := range rows(ctx, db, `SELECT key,value FROM private.mirror_state WHERE key LIKE 'go.snapshot.%' AND value->>'owner'=$1`, m.node.ID) {
		record, _ := r["value"].(M)
		id := str(record, "id")
		created, err := time.Parse(time.RFC3339Nano, str(record, "created"))
		if err != nil || !uuidPattern.MatchString(id) || r["key"] != managedPrefix+id || current["id"] == id || !created.Before(now.AddDate(0, 0, -cfg.BackupDays)) {
			continue
		}
		if err := removeManagedSnapshot(root, id, record); err != nil {
			slog.Warn("retained unverified snapshot", "id", id)
			continue
		}
		exec(ctx, db, `DELETE FROM private.mirror_state WHERE key=$1 AND value->>'owner'=$2`, managedPrefix+id, m.node.ID)
	}
	return nil
}

func removeManagedSnapshot(root *os.Root, id string, record M) error {
	invalid := errors.New("snapshot ownership or contents changed")
	info, err := root.Lstat(id)
	if err != nil || !info.IsDir() {
		return invalid
	}
	dir, err := root.OpenRoot(id)
	if err != nil {
		return err
	}
	defer dir.Close()
	f, err := dir.Open(".")
	if err != nil {
		return err
	}
	entries, err := f.ReadDir(-1)
	f.Close()
	files := []string{"internal.dump", "business.sql.gz", "manifest.json"}
	if err != nil || len(entries) != len(files) {
		return invalid
	}
	checked := map[string]os.FileInfo{}
	for _, name := range files {
		st, err := dir.Lstat(name)
		if err != nil || !st.Mode().IsRegular() {
			return invalid
		}
		file, err := dir.Open(name)
		if err != nil {
			return err
		}
		h := sha256.New()
		_, err = io.Copy(h, file)
		file.Close()
		if err != nil || hex.EncodeToString(h.Sum(nil)) != record[name] {
			return invalid
		}
		checked[name] = st
	}
	for _, name := range files {
		st, err := dir.Lstat(name)
		if err != nil || !os.SameFile(checked[name], st) {
			return invalid
		}
		if err = dir.Remove(name); err != nil {
			return err
		}
	}
	return root.Remove(id)
}
