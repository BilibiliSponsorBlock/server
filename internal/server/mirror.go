package server

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/subtle"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf16"
)

type nodeIdentity struct {
	ID      string `json:"id"`
	Public  string `json:"publicKey"`
	Private string `json:"privateKey"`
	key     ed25519.PrivateKey
}

func nodeID(pub string) string {
	h := sha(pub)
	return h[:8] + "-" + h[8:12] + "-" + h[12:16] + "-" + h[16:20] + "-" + h[20:32]
}

var uuidPattern = regexp.MustCompile(`^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$`)

func loadNode(dir string) (nodeIdentity, error) {
	var n nodeIdentity
	file := filepath.Join(dir, "identity.json")
	if e := os.MkdirAll(dir, 0700); e != nil {
		return n, e
	}
	b, e := os.ReadFile(file)
	if os.IsNotExist(e) {
		pub, priv, e := ed25519.GenerateKey(rand.Reader)
		if e != nil {
			return n, e
		}
		p, e := x509.MarshalPKIXPublicKey(pub)
		if e != nil {
			return n, e
		}
		k, e := x509.MarshalPKCS8PrivateKey(priv)
		if e != nil {
			return n, e
		}
		n.Public = string(pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: p}))
		n.Private = string(pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: k}))
		n.ID = nodeID(n.Public)
		b = encode(n)
		f, e := os.OpenFile(file, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
		if os.IsExist(e) {
			return loadNode(dir)
		}
		if e != nil {
			return n, e
		}
		_, e = f.Write(b)
		closeErr := f.Close()
		if e != nil {
			return n, e
		}
		if closeErr != nil {
			return n, closeErr
		}
	} else if e != nil {
		return n, e
	}
	if json.Unmarshal(b, &n) != nil || nodeID(n.Public) != n.ID {
		return n, errors.New("invalid mirror identity")
	}
	block, _ := pem.Decode([]byte(n.Private))
	if block == nil {
		return n, errors.New("invalid mirror secret")
	}
	key, e := x509.ParsePKCS8PrivateKey(block.Bytes)
	if e != nil {
		return n, e
	}
	var valid bool
	n.key, valid = key.(ed25519.PrivateKey)
	if !valid || !verify(n.Public, []byte(n.ID), ed25519.Sign(n.key, []byte(n.ID))) {
		return n, errors.New("invalid mirror key pair")
	}
	return n, nil
}
func verify(pub string, msg, sig []byte) bool {
	block, _ := pem.Decode([]byte(pub))
	if block == nil {
		return false
	}
	k, e := x509.ParsePKIXPublicKey(block.Bytes)
	p, ok := k.(ed25519.PublicKey)
	return e == nil && ok && ed25519.Verify(p, msg, sig)
}

type uploadStats struct {
	batches, events, failed, rejected, durationMs, lastSuccess atomic.Int64
}

type mirrorService struct {
	uploadStats                                  uploadStats
	s                                            *Server
	node                                         nodeIdentity
	keys                                         map[string][]string
	ready, syncing, backingUp                    atomic.Bool
	downloaded, downloadSize                     atomic.Int64
	lastViewTxMs, lastWriteTxMs                  atomic.Int64
	mu                                           sync.Mutex
	backupJob                                    backupJob
	phase, lastError, lastSuccess, cursor, water string
	client                                       *http.Client
	syncNow, publishNow                          chan struct{}
	uploads                                      chan forwarded
}

func (m *mirrorService) status() M {
	m.mu.Lock()
	defer m.mu.Unlock()
	role := "primary"
	if m.s.C.Mode == "mirror" {
		role = "mirror"
	}
	return M{"protocol": 3, "role": role, "version": buildVersion(), "commit": Commit, "enabled": m.s.C.Mirror.Enabled, "ready": m.ready.Load(), "syncing": m.syncing.Load(), "phase": m.phase, "lastSuccess": nullable(m.lastSuccess), "error": nullable(m.lastError), "cursor": nullable(m.cursor), "highWater": nullable(m.water)}
}
func nullable(s string) any {
	if s == "" {
		return nil
	}
	return s
}
func (m *mirrorService) failed(err error) {
	if m.s.ctx.Err() != nil {
		return
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	m.lastError = "Synchronization failed"
	var he upstreamError
	if errors.As(err, &he) {
		m.lastError = he.Error()
	}
	slog.Error("mirror job failed", "error", err)
}
func (m *mirrorService) init() error {
	c := m.s.C
	m.ready.Store(c.Mode != "mirror")
	m.phase = "disabled"
	m.syncNow = make(chan struct{}, 1)
	m.publishNow = make(chan struct{}, 1)
	if c.Mode == "mirror" {
		m.uploads = make(chan forwarded, c.Mirror.UploadQueueCapacity)
	}
	m.client = &http.Client{Transport: &http.Transport{DialContext: publicDial, MaxIdleConnsPerHost: 4, MaxConnsPerHost: 12, IdleConnTimeout: time.Minute, TLSHandshakeTimeout: 10 * time.Second, ResponseHeaderTimeout: 30 * time.Second}, CheckRedirect: m.s.client.CheckRedirect}
	if c.Mode != "mirror" && c.Mode != "production" {
		return nil
	}
	if c.Mirror.Enabled {
		n, e := loadNode(c.Mirror.StateDirectory)
		if e != nil {
			return e
		}
		m.node = n
	}
	if e := m.setup(); e != nil {
		return e
	}
	if c.Mirror.Enabled {
		m.phase = "serving"
		if !m.ready.Load() {
			m.phase = "initializing"
		}
	}
	return nil
}
func signal(ch chan struct{}) {
	select {
	case ch <- struct{}{}:
	default:
	}
}

var (
	globalIPv6Prefix = netip.MustParsePrefix("2000::/3")
	reservedPrefixes = []netip.Prefix{
		netip.MustParsePrefix("0.0.0.0/8"),
		netip.MustParsePrefix("100.64.0.0/10"),
		netip.MustParsePrefix("192.0.0.0/24"),
		netip.MustParsePrefix("192.0.2.0/24"),
		netip.MustParsePrefix("198.18.0.0/15"),
		netip.MustParsePrefix("198.51.100.0/24"),
		netip.MustParsePrefix("203.0.113.0/24"),
		netip.MustParsePrefix("240.0.0.0/4"),
		netip.MustParsePrefix("2001::/23"),
		netip.MustParsePrefix("2001:db8::/32"),
		netip.MustParsePrefix("2002::/16"),
		netip.MustParsePrefix("3fff::/20"),
	}
)

func publicDial(ctx context.Context, network, addr string) (net.Conn, error) {
	host, port, e := net.SplitHostPort(addr)
	if e != nil {
		return nil, e
	}
	ips, e := net.DefaultResolver.LookupNetIP(ctx, "ip", host)
	if e != nil {
		return nil, e
	}
	for _, ip := range ips {
		ip = ip.Unmap()
		if !ip.IsGlobalUnicast() || ip.IsPrivate() || ip.IsLoopback() || ip.Is6() && !globalIPv6Prefix.Contains(ip) {
			return nil, errors.New("nonpublic origin")
		}
		for _, prefix := range reservedPrefixes {
			if prefix.Contains(ip) {
				return nil, errors.New("reserved origin")
			}
		}
	}
	dialer := net.Dialer{Timeout: 8 * time.Second}
	for _, ip := range ips {
		conn, err := dialer.DialContext(ctx, network, net.JoinHostPort(ip.String(), port))
		if err == nil {
			return conn, nil
		}
	}
	return nil, errors.New("mirror unreachable")
}
func signature(method, uri, ts string, body []byte) []byte {
	if len(body) == 0 || method == "GET" {
		body = []byte("null")
	}
	return encode([]any{method, uri, ts, json.RawMessage(body)})
}

type upstreamError int

func (e upstreamError) Error() string { return fmt.Sprintf("Mirror request failed: HTTP %d", int(e)) }
func (m *mirrorService) call(ctx context.Context, origin, path string, body any, writer io.Writer, limit int64) ([]byte, error) {
	u, e := url.Parse(origin)
	if e != nil || u.Scheme != "https" || u.Host == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" || u.Path != "" && u.Path != "/" || !strings.HasPrefix(path, "/api/mirror/") {
		return nil, errors.New("invalid mirror origin")
	}
	method := "GET"
	var b []byte
	if body != nil {
		method = "POST"
		b = encode(body)
	}
	timeout := 30 * time.Second
	if writer != nil {
		timeout = time.Hour
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	req, e := http.NewRequestWithContext(ctx, method, strings.TrimRight(origin, "/")+path, bytes.NewReader(b))
	if e != nil {
		return nil, e
	}
	ts := text(time.Now().UnixMilli())
	req.Header.Set("X-Mirror-ID", m.node.ID)
	req.Header.Set("X-Mirror-Time", ts)
	req.Header.Set("X-Mirror-Signature", base64.StdEncoding.EncodeToString(ed25519.Sign(m.node.key, signature(method, req.URL.RequestURI(), ts, b))))
	if origin == m.s.C.Mirror.PrimaryURL && !strings.HasPrefix(path, "/api/mirror/challenge") && m.s.C.Mirror.Token != "" {
		req.Header.Set("Authorization", "Bearer "+m.s.C.Mirror.Token)
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	res, e := m.client.Do(req)
	if e != nil {
		return nil, e
	}
	defer res.Body.Close()
	if res.StatusCode != 200 {
		return nil, upstreamError(res.StatusCode)
	}
	if writer != nil {
		n, e := io.Copy(writer, io.LimitReader(res.Body, limit+1))
		if n != limit {
			return nil, errors.New("invalid snapshot length")
		}
		return nil, e
	}
	data, e := io.ReadAll(io.LimitReader(res.Body, int64(m.s.C.Mirror.RequestMaxBytes)*2+1))
	if len(data) > m.s.C.Mirror.RequestMaxBytes*2 {
		return nil, errors.New("oversize response")
	}
	return data, e
}
func (m *mirrorService) primary(ctx context.Context, path string, body any, out any) error {
	b, e := m.call(ctx, m.s.C.Mirror.PrimaryURL, "/api/mirror/"+path, body, nil, 0)
	if e != nil {
		return e
	}
	return json.Unmarshal(b, out)
}
func signedMirrorRequest(q *request, pub string) bool {
	ts := q.r.Header.Get("X-Mirror-Time")
	t, e := strconv.ParseInt(ts, 10, 64)
	if e != nil || len(ts) != 13 || t < q.now-300000 || t > q.now+300000 {
		return false
	}
	sig, e := base64.StdEncoding.DecodeString(q.r.Header.Get("X-Mirror-Signature"))
	return e == nil && verify(pub, signature(q.r.Method, q.r.URL.RequestURI(), ts, q.raw), sig)
}

func validMirrorToken(token string) bool {
	id, secret, found := strings.Cut(token, ".")
	if !found || !uuidPattern.MatchString(id) || len(secret) != base64.RawURLEncoding.EncodedLen(32) {
		return false
	}
	decoded, err := base64.RawURLEncoding.Strict().DecodeString(secret)
	return err == nil && len(decoded) == 32
}

func mirrorTokenHash(q *request) string {
	token, ok := strings.CutPrefix(q.r.Header.Get("Authorization"), "Bearer ")
	if !ok || !validMirrorToken(token) {
		return ""
	}
	return sha(token)
}

func (m *mirrorService) authorized(q *request, pub string, r M) bool {
	if !signedMirrorRequest(q, pub) {
		return false
	}
	digest := mirrorTokenHash(q)
	return digest != "" && subtle.ConstantTimeCompare([]byte(str(r, "token")), []byte(digest)) == 1
}
func (m *mirrorService) serve(q *request) {
	if !q.allow(Limit{Max: 600, WindowMs: 60000}) {
		q.write(status(429))
		return
	}
	out := m.handle(q)
	if out.code != 0 {
		q.write(out)
	}
}
func (q *request) currentSnapshot() (manifest, bool) {
	var snap manifest
	if json.Unmarshal(encode(state(q.ctx, q.d, "snapshot")), &snap) != nil || !snap.valid() {
		return manifest{}, false
	}
	return snap, snap.Epoch == state(q.ctx, q.d, "epoch") && state(q.ctx, q.d, "requiresSnapshot") != true
}

// Keep the public directory and the admin views on the same freshness windows.
const mirrorOnlineSQL = `coalesce(enabled AND verified_at>now()-interval '10 minutes'
	AND last_seen>now()-interval '15 minutes' AND status->>'ready'='true',false)`

// Reports from older nodes only have a commit. Never expose arbitrary status JSON.
const mirrorCommitSQL = `CASE WHEN jsonb_typeof(status->'commit')='string' AND status->>'commit' ~ '^[A-Za-z0-9_.+-]{1,80}$' THEN status->>'commit' END`
const mirrorBuildColumns = mirrorCommitSQL + ` AS commit,
	CASE WHEN jsonb_typeof(status->'version')='string' AND status->>'version' ~ '^[A-Za-z0-9][A-Za-z0-9_./+-]{0,79}$'
		THEN status->>'version' ELSE ` + mirrorCommitSQL + ` END AS version`
const mirrorStatusColumns = `coalesce(status->>'ready'='true',false) AS ready,
	` + mirrorOnlineSQL + ` AS online, ` + mirrorBuildColumns

func mirrorOriginKey(u *url.URL) string {
	return strings.TrimSuffix(strings.ToLower(u.Host), ":443")
}

// Never derive the primary domain from request headers.
func (m *mirrorService) publicNodes(q *request) result {
	c := q.C.Mirror
	if !c.DirectoryEnabled {
		return status(404)
	}
	list := q.tail == "list"
	if q.C.Mode == "mirror" {
		if list {
			return m.proxy(q, nil)
		}
		return status(404)
	}
	now := iso(q.now)
	ready := m.ready.Load()
	online := !list && ready && q.healthy()
	nodes := make([]M, 0, 1+len(c.PrimaryURLs))
	primaryHosts := make(map[string]bool, 1+len(c.PrimaryURLs))
	for _, raw := range append([]string{c.PrimaryURL}, c.PrimaryURLs...) {
		primary := mirrorOrigin(raw)
		if primary == nil {
			return problem(503, "Invalid primary URL")
		}
		key := mirrorOriginKey(primary)
		if primaryHosts[key] {
			continue
		}
		primaryHosts[key] = true
		node := M{"type": "primary", "name": "主站", "url": primary.String(), "domain": primary.Hostname(), "lastSeen": now, "version": buildVersion(), "commit": Commit}
		if list {
			// Give each address a stable directory ID, independent of the signing identity.
			node["id"] = nodeID("primary:" + key)
		} else {
			node["ready"], node["online"], node["verifiedAt"] = ready, online, nil
		}
		nodes = append(nodes, node)
	}
	if c.Enabled && m.node.ID != "" {
		const directory = ` FROM private.mirror WHERE enabled AND public_key IS NOT NULL AND verified_at IS NOT NULL AND url IS NOT NULL`
		query := `SELECT name,url,last_seen AS "lastSeen",verified_at AS "verifiedAt",` + mirrorStatusColumns + directory + ` ORDER BY online DESC,name,id`
		if list {
			query = `SELECT id::text,name,url,last_seen AS "lastSeen",` + mirrorBuildColumns + directory + ` AND ` + mirrorOnlineSQL + ` ORDER BY name,id`
		}
		for _, node := range q.all(query) {
			origin := mirrorOrigin(str(node, "url"))
			if origin == nil || primaryHosts[mirrorOriginKey(origin)] {
				continue
			}
			node["type"] = "mirror"
			node["url"] = origin.String()
			node["domain"] = origin.Hostname()
			nodes = append(nodes, node)
		}
	}
	if list {
		return ok(M{"mirrors": nodes, "updatedAt": now})
	}
	return ok(M{"nodes": nodes, "updatedAt": now})
}

func (m *mirrorService) handle(q *request) result {
	c := q.C.Mirror
	method := q.r.Method
	route := method + " " + q.tail
	if route == "GET status" {
		v := m.status()
		v["healthy"] = q.healthy()
		return ok(v)
	}
	if route == "GET nodes" || route == "GET list" {
		return m.publicNodes(q)
	}
	if !c.Enabled || m.node.ID == "" {
		return problem(503, "Mirror service is disabled")
	}
	if route == "GET challenge" {
		nonce := q.v("nonce")
		if len(nonce) != 64 || !prefixRE.MatchString(nonce) {
			return status(400)
		}
		health := M{"healthy": q.healthy(), "ready": m.ready.Load(), "role": m.status()["role"], "protocol": 3}
		return ok(M{"id": m.node.ID, "health": health, "signature": base64.StdEncoding.EncodeToString(ed25519.Sign(m.node.key, encode([]any{nonce, m.node.ID, health})))})
	}
	if q.C.Mode == "mirror" {
		return status(404)
	}
	id := q.r.Header.Get("X-Mirror-ID")
	if !uuidPattern.MatchString(id) {
		return status(401)
	}
	if route == "POST report" {
		pub, name, origin := str(q.body, "publicKey"), strings.TrimSpace(str(q.body, "name")), str(q.body, "url")
		if id != nodeID(pub) || q.body["id"] != id || len(pub) > 1024 || len(name) > 100 || name == "" || len(origin) > 2048 {
			return status(400)
		}
		digest := mirrorTokenHash(q)
		if !canReport(q, id, pub, digest) {
			return status(401)
		}
		nonce := sha(uuid())
		b, e := m.call(q.ctx, origin, "/api/mirror/challenge?nonce="+nonce, nil, nil, 0)
		if e != nil {
			return status(503)
		}
		var proof struct {
			ID, Signature string
			Health        json.RawMessage
		}
		if json.Unmarshal(b, &proof) != nil {
			return status(403)
		}
		sig, _ := base64.StdEncoding.DecodeString(proof.Signature)
		var health M
		if proof.ID != id || !verify(pub, encode([]any{nonce, id, proof.Health}), sig) || json.Unmarshal(proof.Health, &health) != nil || health["healthy"] != true || health["role"] != "mirror" || num(health["protocol"]) != 3 {
			return status(403)
		}
		reported, _ := q.body["status"].(M)
		commit, _ := reported["commit"].(string)
		version, _ := reported["version"].(string)
		st := M{"ready": health["ready"] == true, "commit": commit, "version": version, "phase": str(reported, "phase")}
		return saveMirrorReport(q, id, pub, digest, name, origin, st)
	}
	r := q.one(`SELECT enabled,token,public_key,verified_at>now()-interval '10 minutes' AS fresh FROM private.mirror WHERE id=$1`, id)
	if r["enabled"] != true || !m.authorized(q, str(r, "public_key"), r) {
		return status(401)
	}
	if r["fresh"] != true {
		return status(403)
	}
	switch route {
	case "GET snapshot":
		snap, valid := q.currentSnapshot()
		if !valid {
			return status(503)
		}
		return ok(snap)
	case "GET changes":
		return m.changes(q)
	case "POST ack":
		cur, e := strconv.ParseInt(q.v("cursor"), 10, 64)
		if e != nil || cur < 0 || cur > sequence(state(q.ctx, q.d, "published")) || q.v("epoch") != state(q.ctx, q.d, "epoch") {
			return status(400)
		}
		q.exec(`UPDATE private.mirror SET acknowledged_cursor=$1,last_seen=now() WHERE id=$2`, text(cur), id)
		return ok(M{"ok": true})
	case "POST upload":
		return m.upload(q, id)
	}
	if parts := strings.Split(q.tail, "/"); method == "GET" && len(parts) == 3 && parts[0] == "snapshot" && parts[2] == "download" && uuidPattern.MatchString(parts[1]) {
		snap, valid := q.currentSnapshot()
		if !valid || snap.ID != parts[1] {
			return status(409)
		}
		http.ServeFile(q.w, q.r, filepath.Join(c.BackupDirectory, parts[1], "business.sql.gz"))
		return result{}
	}
	return status(404)
}
func (m *mirrorService) changes(q *request) result {
	st := M{}
	for _, r := range q.all(`SELECT key,value FROM private.mirror_state WHERE key IN ('published','logFloor','epoch','requiresSnapshot')`) {
		st[str(r, "key")] = r["value"]
	}
	read := func(k string, def int64) int64 {
		if !q.has(k) {
			return def
		}
		n, e := strconv.ParseInt(q.v(k), 10, 64)
		if e != nil || text(n) != q.v(k) {
			return -1
		}
		return n
	}
	pub := sequence(st["published"])
	cur, off, high := read("cursor", 0), read("offset", 0), read("highWater", pub)
	if cur < 0 || off < 0 || high < cur || high > pub {
		return status(400)
	}
	if st["epoch"] != q.v("epoch") || st["requiresSnapshot"] == true || cur < sequence(st["logFloor"]) {
		return problem(409, "snapshot_required")
	}
	lim := q.C.Mirror.RequestMaxBytes
	page := M{"epoch": st["epoch"], "highWater": text(high), "event": nil}
	events := []M{}
	remaining := lim - 256
	for _, r := range q.all(`WITH sizes AS MATERIALIZED (SELECT sequence,octet_length(payload) AS n FROM private.mirror_log WHERE sequence>$1 AND sequence<=$2 ORDER BY sequence LIMIT 100),bounded AS (SELECT sequence,sum(n) OVER (ORDER BY sequence) AS total FROM sizes) SELECT l.sequence::text,l.transaction_id AS transaction,l.payload,l.digest FROM bounded b JOIN private.mirror_log l USING(sequence) WHERE b.total<=$3 OR b.sequence=$1::bigint+1 ORDER BY l.sequence`, cur, high, lim) {
		payload := str(r, "payload")
		if off == 0 && len(payload) < remaining {
			if size := len(encode(r)) + 1; size <= remaining {
				events = append(events, r)
				remaining -= size
				continue
			}
		}
		if len(events) > 0 {
			break
		}
		chunk, end, complete := mirrorChunk(payload, off, lim/8)
		if chunk == "" {
			return status(400)
		}
		delete(r, "payload")
		r["offset"] = off
		r["nextOffset"] = end
		r["chunk"] = chunk
		r["complete"] = complete
		page["event"] = r
		break
	}
	page["events"] = events
	return ok(page)
}

// The wire protocol counts JavaScript UTF-16 units. Slice only at rune boundaries.
func mirrorChunk(payload string, off int64, limit int) (string, int64, bool) {
	start := -1
	var n int64
	for i, r := range payload {
		if n == off {
			start = i
		}
		width := int64(utf16.RuneLen(r))
		if n+width-off > int64(limit) {
			if start < 0 {
				break
			}
			return payload[start:i], n, false
		}
		n += width
	}
	if start < 0 {
		return "", 0, false
	}
	return payload[start:], n, true
}
