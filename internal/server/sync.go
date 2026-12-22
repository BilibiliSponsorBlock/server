package server

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

func utf16Length(s string) int {
	n := 0
	for _, r := range s {
		if r > 0xffff {
			n += 2
		} else {
			n++
		}
	}
	return n
}

func (m *mirrorService) report(ctx context.Context) (string, error) {
	c := m.s.C.Mirror
	var r struct {
		Epoch    string
		Protocol int
		Versions schemaVersions
	}
	e := m.primary(ctx, "report", M{"id": m.node.ID, "name": c.Name, "url": c.PublicURL, "publicKey": m.node.Public, "status": m.status()}, &r)
	if e != nil {
		return "", e
	}
	if r.Protocol != 3 || !uuidPattern.MatchString(r.Epoch) || r.Versions != versions() {
		return "", errors.New("primary schema/protocol mismatch")
	}
	return r.Epoch, nil
}

type event struct {
	Sequence, Transaction, Digest, Payload, Chunk string
	Offset, NextOffset                            int
	Complete                                      bool
}

func (m *mirrorService) pull(ctx context.Context, epoch, cursor string) (string, error) {
	var high string
	var pending *os.File
	defer func() {
		if pending != nil {
			pending.Close()
			os.Remove(pending.Name())
		}
	}()
	var id, digest string
	offset := 0
	reported := time.Now()
	for {
		if time.Since(reported) > 5*time.Minute {
			if _, err := m.report(ctx); err != nil {
				return cursor, err
			}
			reported = time.Now()
		}
		params := url.Values{"epoch": {epoch}, "cursor": {cursor}, "offset": {text(offset)}}
		if high != "" {
			params.Set("highWater", high)
		}
		var p struct {
			Epoch, HighWater string
			Events           []event
			Event            *event
		}
		if err := m.primary(ctx, "changes?"+params.Encode(), nil, &p); err != nil {
			return cursor, err
		}
		if p.Epoch != epoch || p.HighWater == "" || high != "" && p.HighWater != high || len(p.Events) > 100 {
			return cursor, errors.New("invalid incremental page")
		}
		high = p.HighWater
		m.mu.Lock()
		m.water = high
		m.mu.Unlock()
		if v := p.Event; v != nil {
			if len(p.Events) > 0 || v.Offset != offset || v.NextOffset <= offset || utf16Length(v.Chunk)+offset != v.NextOffset || sequence(v.Sequence) != sequence(cursor)+1 {
				return cursor, errors.New("invalid incremental chunk")
			}
			if offset == 0 {
				var err error
				pending, err = os.CreateTemp(m.s.C.Mirror.StateDirectory, ".incoming-")
				if err != nil {
					return cursor, err
				}
				id = v.Transaction
				digest = v.Digest
			}
			if id != v.Transaction || digest != v.Digest {
				return cursor, errors.New("changed incremental event")
			}
			if _, err := io.WriteString(pending, v.Chunk); err != nil {
				return cursor, err
			}
			offset = v.NextOffset
			if !v.Complete {
				continue
			}
			if e := pending.Close(); e != nil {
				return cursor, e
			}
			b, e := os.ReadFile(pending.Name())
			os.Remove(pending.Name())
			pending = nil
			if e != nil {
				return cursor, e
			}
			v.Payload = string(b)
			p.Events = []event{*v}
			offset = 0
		}
		if offset != 0 || len(p.Events) == 0 && cursor != high {
			return cursor, errors.New("missing incremental event")
		}
		for _, ev := range p.Events {
			if sequence(ev.Sequence) > sequence(high) || sequence(ev.Sequence) != sequence(cursor)+1 {
				return cursor, errors.New("replication sequence gap")
			}
			if e := m.apply(ctx, epoch, ev.Sequence, ev.Transaction, ev.Payload, ev.Digest); e != nil {
				return cursor, e
			}
			cursor = ev.Sequence
		}
		m.mu.Lock()
		m.cursor = cursor
		m.mu.Unlock()
		if high == cursor {
			return cursor, nil
		}
	}
}

type snapshotProgress struct{ m *mirrorService }

func (p snapshotProgress) Write(b []byte) (int, error) {
	p.m.downloaded.Add(int64(len(b)))
	return len(b), nil
}

func (m *mirrorService) sync(ctx context.Context) error {
	if !m.syncing.CompareAndSwap(false, true) {
		return nil
	}
	defer m.syncing.Store(false)
	return guard(func() error {
		db := m.s.db
		lease, e := db.Conn(ctx)
		must(e)
		defer lease.Close()
		if one(ctx, lease, "SELECT pg_try_advisory_lock(76143005) AS ok")["ok"] != true {
			return nil
		}
		defer lease.ExecContext(context.Background(), "SELECT pg_advisory_unlock(76143005)")
		epoch, e := m.report(ctx)
		if e != nil {
			return e
		}
		st, _ := state(ctx, db, "replica").(M)
		cursor := str(st, "cursor")
		reset := func() error {
			m.ready.Store(false)
			m.mu.Lock()
			m.phase = "restoring"
			m.cursor, m.water = "", ""
			m.mu.Unlock()
			var snap manifest
			if e := m.primary(ctx, "snapshot", nil, &snap); e != nil {
				return e
			}
			if snap.Epoch != epoch || !snap.valid() {
				return errors.New("invalid snapshot manifest")
			}
			dir := m.s.C.Mirror.StateDirectory
			file, e := os.CreateTemp(dir, ".snapshot-")
			if e != nil {
				return e
			}
			defer os.Remove(file.Name())
			m.downloaded.Store(0)
			m.downloadSize.Store(snap.Bytes)
			_, e = m.call(ctx, m.s.C.Mirror.PrimaryURL, "/api/mirror/snapshot/"+snap.ID+"/download", nil, io.MultiWriter(file, snapshotProgress{m}), snap.Bytes)
			m.downloadSize.Store(0)
			file.Close()
			if e != nil {
				return e
			}
			rollback := filepath.Join(dir, "before-restore.dump")
			if e = m.dump(ctx, rollback, ""); e != nil {
				return e
			}
			if e = m.restore(ctx, snap, file.Name()); e != nil {
				return e
			}
			os.Remove(rollback)
			cursor = snap.Cursor
			return nil
		}
		if st["epoch"] != epoch {
			if e := reset(); e != nil {
				return e
			}
		}
		cursor, e = m.pull(ctx, epoch, cursor)
		if e == upstreamError(409) {
			if err := reset(); err != nil {
				return err
			}
			cursor, e = m.pull(ctx, epoch, cursor)
		}
		if e != nil {
			return e
		}
		if e = m.primary(ctx, "ack", M{"epoch": epoch, "cursor": cursor}, &M{}); e != nil {
			return e
		}
		exec(ctx, db, `UPDATE private.mirror_state SET value=jsonb_set(value,'{ready}','true'::jsonb) WHERE key='replica'`)
		m.ready.Store(true)
		timeStr := iso(time.Now().UnixMilli())
		store(ctx, db, "lastSuccess", timeStr)
		m.mu.Lock()
		m.lastSuccess = timeStr
		m.phase = "serving"
		m.lastError = ""
		m.mu.Unlock()
		_, e = m.report(ctx)
		return e
	})
}
func (m *mirrorService) syncLoop() {
	ctx := m.s.ctx
	for {
		err := m.sync(ctx)
		delay := time.Duration(m.s.C.Mirror.IntervalMs) * time.Millisecond
		if err != nil {
			m.failed(err)
			delay = min(delay, time.Minute)
			if err == upstreamError(429) {
				select {
				case <-ctx.Done():
					return
				case <-time.After(time.Minute):
					continue
				}
			}
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(delay):
		case <-m.syncNow:
			select {
			case <-ctx.Done():
				return
			case <-time.After(250 * time.Millisecond):
			}
		}
	}
}
func (m *mirrorService) proxy(q *request, params map[string]string) result {
	if q.r.Header.Get("X-BSB-Statistics-Proxy") == "1" {
		return status(503)
	}
	path := map[string]string{
		"overview": "overview", "leaderboard": "leaderboard",
		"communitystats": "communityStats", "contributionstats": "contributionStats",
		"mirror": "mirror/list",
	}[q.name]
	v := url.Values{}
	for k, val := range params {
		v.Set(k, val)
	}
	addr := strings.TrimSuffix(q.C.Mirror.PrimaryURL, "/") + "/api/" + path + "?" + v.Encode()
	key := "go:proxy:" + sha(addr)
	type response struct {
		Data    json.RawMessage
		Expires int64
		Status  int
	}
	res, _, _ := m.s.flight.Do(key, func() (any, error) {
		ctx, cancel := context.WithTimeout(m.s.ctx, 15*time.Second)
		defer cancel()
		var cached response
		if q.redis != nil {
			if data, e := q.redis.Get(ctx, key).Bytes(); e == nil && json.Unmarshal(data, &cached) == nil && cached.Expires > q.now {
				return cached, nil
			}
		}
		req, e := http.NewRequestWithContext(ctx, "GET", addr, nil)
		if e != nil {
			return response{}, nil
		}
		req.Header.Set("X-BSB-Statistics-Proxy", "1")
		r, e := m.client.Do(req)
		if e != nil {
			return response{}, nil
		}
		defer r.Body.Close()
		data, e := io.ReadAll(io.LimitReader(r.Body, 2<<20))
		if e != nil || !json.Valid(data) {
			return response{}, nil
		}
		reply := response{data, 0, r.StatusCode}
		if r.StatusCode == 200 && !strings.Contains(r.Header.Get("Cache-Control"), "no-store") {
			for _, part := range strings.Split(r.Header.Get("Cache-Control"), ",") {
				if s, ok := strings.CutPrefix(strings.TrimSpace(part), "s-maxage="); ok {
					n, _ := strconv.Atoi(s)
					age, _ := strconv.Atoi(r.Header.Get("Age"))
					reply.Expires = min((q.now/300000+1)*300000, q.now+int64(n-age)*1000)
				}
			}
			if ttl := reply.Expires - time.Now().UnixMilli(); ttl > 0 && q.redis != nil {
				q.redis.Set(ctx, key, encode(reply), time.Duration(ttl)*time.Millisecond)
			}
		}
		return reply, nil
	})
	r := res.(response)
	if q.name == "overview" || q.name == "leaderboard" {
		st := q.stats
		if r.Status == 200 && r.Expires > q.now {
			var ts struct{ GeneratedAt time.Time }
			if json.Unmarshal(r.Data, &ts) == nil {
				st.remember(q.name, key, snapshot{r.Data, ts.GeneratedAt.UnixMilli()}, q.now)
			}
		} else if r.Status == 0 || r.Status >= 500 {
			if old := st.fallback(q.name, key, q.now); len(old) > 0 {
				return ok(old)
			}
		}
	}

	if r.Status == 0 {
		return status(503)
	}
	q.cacheFor((r.Expires - time.Now().UnixMilli()) / 1000)
	return result{r.Status, []byte(r.Data)}
}
