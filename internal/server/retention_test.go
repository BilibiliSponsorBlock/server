package server

import (
	"testing"
	"time"
)

func TestMirrorLogRetention(t *testing.T) {
	s := fixture(t)
	if s.C.Mirror.LogDays != 7 {
		t.Fatalf("unexpected mirror log retention: %d", s.C.Mirror.LogDays)
	}
	exec(s.ctx, s.db, `INSERT INTO private.mirror_log(sequence,transaction_id,payload,digest,created_at) VALUES
		(1,$1,'[]','old',now()-interval '8 days'),
		(2,$2,'[]','recent',now()-interval '6 days')`, uuid(), uuid())
	if err := s.mirror.expire(s.ctx); err != nil {
		t.Fatal(err)
	}
	rows := rows(s.ctx, s.db, `SELECT sequence::text FROM private.mirror_log ORDER BY sequence`)
	if len(rows) != 1 || str(rows[0], "sequence") != "2" {
		t.Fatalf("unexpected mirror log rows after retention: %v", rows)
	}
	if got := state(s.ctx, s.db, "logFloor"); got != "1" {
		t.Fatalf("log floor = %v, want 1", got)
	}
}

func TestReceiptRetention(t *testing.T) {
	s := fixture(t)
	if s.C.Mirror.ReceiptDays != 31 {
		t.Fatalf("unexpected receipt retention: %d", s.C.Mirror.ReceiptDays)
	}
	s.C.Mirror.ReceiptDays = 45
	now := time.Now().UTC().Truncate(time.Microsecond)
	cutoff := now.AddDate(0, 0, -s.C.Mirror.ReceiptDays)
	node := uuid()
	const batchLimit = receiptCleanupBatch * receiptCleanupBatches
	targets := []struct{ table, timestamp string }{
		{"private.mirror_operation_receipts", "created_at"},
		{"private.statistics_view_receipts", "applied_at"},
	}
	for _, target := range targets {
		exec(s.ctx, s.db, `INSERT INTO `+target.table+`(node_id,operation_id,digest,result,`+target.timestamp+`)
			SELECT $1,gen_random_uuid(),'digest','old',$2 FROM generate_series(1,$3::int)`, node, cutoff.Add(-time.Second), batchLimit+1)
		exec(s.ctx, s.db, `INSERT INTO `+target.table+`(node_id,operation_id,digest,result,`+target.timestamp+`)
			VALUES($1,gen_random_uuid(),'digest','boundary',$2),($1,gen_random_uuid(),'digest','recent',$3)`, node, cutoff, cutoff.Add(time.Minute))
	}
	for _, want := range []int64{1, 0, 0} {
		if err := s.mirror.cleanupReceipts(s.ctx, now); err != nil {
			t.Fatal(err)
		}
		for _, target := range targets {
			r := one(s.ctx, s.db, `SELECT count(*) FILTER (WHERE result='old') expired, count(*) kept FROM `+target.table)
			if r["expired"] != want || r["kept"] != want+2 {
				t.Fatalf("%s: got %v, want %d expired and two unexpired receipts", target.table, r, want)
			}
		}
	}
}
