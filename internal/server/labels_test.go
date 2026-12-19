package server

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"fmt"
	"reflect"
	"testing"

	"github.com/lib/pq"
)

const labelBatchPath = "/api/videoLabels/batch"

func TestBatchLabelsValidation(t *testing.T) {
	s := &Server{C: Defaults()}
	id := "BV1234567890"
	tooMany := make([]string, maxLabelBatch+1)
	for i := range tooMany {
		tooMany[i] = id
	}
	for _, body := range []M{
		nil, {}, {"videoIDs": id}, {"videoIDs": []string{}}, {"videoIDs": []any{id, 1}},
		{"videoIDs": []string{id, "bad"}}, {"videoIDs": []string{id}, "cid": "1"},
		{"videoIDs": tooMany},
	} {
		fetch(t, s, "POST", labelBatchPath, body, 400)
	}
	fetch(t, s, "POST", labelBatchPath+"?videoID="+id, M{"videoIDs": []string{id}}, 400)
	for _, method := range []string{"GET", "HEAD", "PUT", "DELETE"} {
		fetch(t, s, method, labelBatchPath, nil, 405)
	}
	fetch(t, s, "OPTIONS", labelBatchPath, nil, 204)
}

func TestBatchLabels(t *testing.T) {
	s := fixture(t)
	first, second, empty := "BV1234567890", "BV1234567891", "BV1234567892"
	seed(t, s, empty) // A skip is not a full-video label.
	add := func(id, cid, category string, locked, hidden, shadow, votes int) {
		key := seed(t, s, uuid())
		exec(s.ctx, s.db, `UPDATE "sponsorTimes" SET "videoID"=$1, "hashedVideoID"=$2, cid=$3, category=$4, "actionType"='full', locked=$5, hidden=$6, "shadowHidden"=$7, votes=$8 WHERE "UUID"=$9`, id, sha(id), cid, category, locked, hidden, shadow, votes, key)
	}
	add(first, "1", "sponsor", 0, 0, 0, 1)
	add(first, "1", "selfpromo", 1, 0, 0, 1)
	add(first, "2", "sponsor", 0, 0, 0, 1)
	add(first, "2", "selfpromo", 0, 0, 0, 1)
	add(second, "1", "aigc_video", 0, 0, 0, 1)
	add(empty, "1", "sponsor", 1, 1, 0, 1)
	add(empty, "2", "sponsor", 1, 0, 1, 1)
	add(empty, "3", "sponsor", 1, 0, 0, -2)
	body := M{"videoIDs": []string{second, empty, first, second}}
	w := call(s, "POST", labelBatchPath, body)
	if w.Code != 200 || w.Header().Get("Cache-Control") != "no-store" {
		t.Fatal(w.Code, w.Body.String())
	}
	type group struct {
		VideoID  string
		Segments []M
	}
	got := parsed[[]group](t, w.Body.String())
	if len(got) != 3 || got[0].VideoID != second || got[1].VideoID != empty || got[2].VideoID != first || got[1].Segments == nil || len(got[1].Segments) != 0 {
		t.Fatal(got)
	}
	if len(got[0].Segments) != 1 || got[0].Segments[0]["category"] != "aigc_video" || len(got[2].Segments) != 2 {
		t.Fatal(got)
	}
	for _, row := range got[2].Segments {
		if row["category"] != (map[string]string{"1": "selfpromo", "2": "sponsor"})[str(row, "cid")] {
			t.Fatal(row)
		}
	}
	s.cache.clear()
	for _, g := range got {
		single := parsed[[]M](t, fetch(t, s, "GET", "/api/videoLabels?videoID="+g.VideoID, nil, 200))
		if !reflect.DeepEqual(g.Segments, single) {
			t.Fatal(g, single)
		}
	}
	batch := make([]string, maxLabelBatch)
	for i := range batch {
		batch[i] = fmt.Sprintf("BV%010d", i)
	}
	all := parsed[[]group](t, fetch(t, s, "POST", labelBatchPath, M{"videoIDs": batch}, 200))
	if len(all) != maxLabelBatch || all[len(all)-1].VideoID != batch[len(batch)-1] {
		t.Fatal("batch at the limit was truncated")
	}
	mirror := &Server{C: s.C, db: s.db, cache: newCache(4096), mirror: &mirrorService{}}
	mirror.C.Mode = "mirror"
	fetch(t, mirror, "POST", labelBatchPath, body, 503)
	mirror.mirror.ready.Store(true)
	if v := fetch(t, mirror, "POST", labelBatchPath, body, 200); v != w.Body.String() {
		t.Fatal(v)
	}
}

// Record the actual array sent to PostgreSQL, not just the returned rows.
type labelQueries struct {
	executor
	batches    [][]string
	beforeRead func()
}

func (d *labelQueries) QueryContext(ctx context.Context, query string, args ...any) (*sql.Rows, error) {
	v, err := driver.DefaultParameterConverter.ConvertValue(args[0])
	if err != nil {
		return nil, err
	}
	var ids pq.StringArray
	if err := ids.Scan(v); err != nil {
		return nil, err
	}
	d.batches = append(d.batches, ids)
	if d.beforeRead != nil {
		d.beforeRead()
	}
	return d.executor.QueryContext(ctx, query, args...)
}

func TestBatchLabelCache(t *testing.T) {
	for _, compressed := range []bool{false, true} {
		t.Run(fmt.Sprintf("compressed=%t", compressed), func(t *testing.T) {
			s := redisFixture(t)
			s.C.Redis.UseCompression = compressed
			a, b, c := "BV"+sha(uuid())[:10], "BV"+sha(uuid())[:10], "BV"+sha(uuid())[:10]
			for _, id := range []string{a, b} {
				key := seed(t, s, id)
				exec(s.ctx, s.db, `UPDATE "sponsorTimes" SET "actionType"='full' WHERE "UUID"=$1`, key)
			}
			single := fetch(t, s, "GET", "/api/videoLabels?videoID="+a, nil, 200)
			s.cache.clear() // Only Redis knows a. Both b and c must share one SQL query.
			db := &labelQueries{executor: s.db}
			q := &request{Server: s, d: db, ctx: s.ctx}
			ids := []string{a, b, c}
			out := q.cachedLabels(ids)
			if string(out[a]) != single || string(out[b]) == "[]" || string(out[c]) != "[]" || !reflect.DeepEqual(db.batches, [][]string{{b, c}}) {
				t.Fatal(db.batches, string(encode(out)))
			}
			s.cache.clear()
			if hits := q.cachedLabels(ids); !reflect.DeepEqual(hits, out) || len(db.batches) != 1 {
				t.Fatal("Redis hits, including an empty array, must not reach PostgreSQL", db.batches)
			}
			key := seed(t, s, c)
			exec(s.ctx, s.db, `UPDATE "sponsorTimes" SET "actionType"='full' WHERE "UUID"=$1`, key)
			s.invalidate(s.videoKeys(c)...)
			fresh := q.cachedLabels(ids)
			if string(fresh[c]) == "[]" || !reflect.DeepEqual(db.batches, [][]string{{b, c}, {c}}) {
				t.Fatal("only the invalidated video should be reloaded", db.batches)
			}
			s.cache.clear()
			if v, err := s.cacheRead(s.ctx, s.labelKey(c)); err != nil || string(v) != string(fresh[c]) {
				t.Fatal("batch did not fill the single-video cache", err)
			}

			// Simulate another node invalidating one fill after MGET but before SQL completes.
			x, y := "BV"+sha(uuid())[:10], "BV"+sha(uuid())[:10]
			db.beforeRead = func() {
				if s.redis.Del(s.ctx, fillKey(s.labelKey(x))).Val() != 1 {
					t.Fatal("missing reservation before database read")
				}
			}
			q.cachedLabels([]string{x, y})
			if data, _ := s.cacheRead(s.ctx, s.labelKey(x)); data != nil {
				t.Fatal("invalidated fill was written to Redis")
			}
			if data, err := s.cacheRead(s.ctx, s.labelKey(y)); err != nil || string(data) != "[]" {
				t.Fatal("unrelated fill was discarded", err)
			}
		})
	}
}
