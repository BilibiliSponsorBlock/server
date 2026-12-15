package server

import (
	"bytes"
	"crypto/ed25519"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"testing"
)

func TestMirrorIdentityPersistence(t *testing.T) {
	dir := t.TempDir()
	n, err := loadNode(dir)
	if err != nil {
		t.Fatal(err)
	}
	block, _ := pem.Decode([]byte(n.Public))
	if block == nil || block.Type != "PUBLIC KEY" {
		t.Fatal("missing public key PEM")
	}
	key, err := x509.ParsePKIXPublicKey(block.Bytes)
	if err != nil {
		t.Fatal(err)
	}
	pub, ok := key.(ed25519.PublicKey)
	if !ok || !bytes.Equal(pub, n.key.Public().(ed25519.PublicKey)) {
		t.Fatal("public and private keys do not match")
	}
	digest := sha256.Sum256([]byte(n.Public))
	h := hex.EncodeToString(digest[:])
	wantID := fmt.Sprintf("%s-%s-%s-%s-%s", h[:8], h[8:12], h[12:16], h[16:20], h[20:32])
	if n.ID != wantID {
		t.Fatalf("identity ID = %q, want %q", n.ID, wantID)
	}
	before, err := os.ReadFile(filepath.Join(dir, "identity.json"))
	if err != nil {
		t.Fatal(err)
	}
	reloaded, err := loadNode(dir)
	if err != nil || reloaded.ID != n.ID || reloaded.Public != n.Public || reloaded.Private != n.Private || !bytes.Equal(reloaded.key, n.key) {
		t.Fatalf("identity changed on reload: %v", err)
	}
	after, err := os.ReadFile(filepath.Join(dir, "identity.json"))
	if err != nil || !bytes.Equal(before, after) {
		t.Fatalf("identity file changed on reload: %v", err)
	}

	other, err := loadNode(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name string
		edit func(*nodeIdentity)
	}{
		{"wrong ID", func(v *nodeIdentity) { v.ID = other.ID }},
		{"wrong private key", func(v *nodeIdentity) { v.Private = other.Private }},
		{"malformed private key", func(v *nodeIdentity) { v.Private = "invalid" }},
		{"malformed public key", func(v *nodeIdentity) { v.Public = "invalid"; v.ID = nodeID(v.Public) }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			bad := n
			tc.edit(&bad)
			data, err := json.Marshal(bad)
			if err != nil {
				t.Fatal(err)
			}
			path := filepath.Join(t.TempDir(), "identity.json")
			if err := os.WriteFile(path, data, 0600); err != nil {
				t.Fatal(err)
			}
			if _, err := loadNode(filepath.Dir(path)); err == nil {
				t.Fatal("accepted a corrupt identity")
			}
			got, err := os.ReadFile(path)
			if err != nil || !bytes.Equal(got, data) {
				t.Fatalf("corrupt identity was silently replaced: %v", err)
			}
		})
	}
}

func TestMirrorSignatureVector(t *testing.T) {
	// RFC 8032, section 7.1, test 1: a fixed public key and signature of an empty message.
	pub, err := hex.DecodeString("d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a")
	if err != nil {
		t.Fatal(err)
	}
	sig, err := hex.DecodeString("e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b")
	if err != nil {
		t.Fatal(err)
	}
	der, err := x509.MarshalPKIXPublicKey(ed25519.PublicKey(pub))
	if err != nil {
		t.Fatal(err)
	}
	public := string(pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: der}))
	if !verify(public, nil, sig) {
		t.Fatal("rejected RFC 8032 signature")
	}
	if verify(public, []byte("tampered"), sig) || verify(public, nil, sig[:len(sig)-1]) || verify("invalid PEM", nil, sig) {
		t.Fatal("accepted invalid signature or public key")
	}
}

func TestMirrorAuthorization(t *testing.T) {
	n, err := loadNode(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	const now int64 = 1700000000000
	const route = "/api/mirror/upload?batch=1"
	const body = `{"operations":[{"id":"operation","text":"镜像 <a>&\n"}],"viewBatch":false}`
	const message = `["POST","/api/mirror/upload?batch=1","1700000000000",{"operations":[{"id":"operation","text":"镜像 <a>&\n"}],"viewBatch":false}]`
	if got := string(signature("POST", route, strconv.FormatInt(now, 10), []byte(body))); got != message {
		t.Fatalf("signature message = %s, want %s", got, message)
	}
	s := &Server{C: Defaults()}
	s.C.Mirror.RequireAuth = true
	m := mirrorService{s: s}
	token := uuid() + "." + base64.RawURLEncoding.EncodeToString(make([]byte, 32))
	record := M{"token": sha(token)}
	newRequest := func() *request {
		r := httptest.NewRequest("POST", route, bytes.NewBufferString(body))
		r.Header.Set("X-Mirror-Time", strconv.FormatInt(now, 10))
		r.Header.Set("X-Mirror-Signature", base64.StdEncoding.EncodeToString(ed25519.Sign(n.key, []byte(message))))
		r.Header.Set("Authorization", "Bearer "+token)
		return &request{Server: s, r: r, raw: []byte(body), now: now}
	}
	if !m.authorized(newRequest(), n.Public, record) {
		t.Fatal("valid signed request was rejected")
	}
	for _, tc := range []struct {
		name string
		edit func(*request)
	}{
		{"method changed", func(q *request) { q.r.Method = "PUT" }},
		{"path changed", func(q *request) { q.r.URL.Path = "/api/mirror/ack" }},
		{"query changed", func(q *request) { q.r.URL.RawQuery = "batch=2" }},
		{"body changed", func(q *request) { q.raw = []byte(`{"operations":[],"viewBatch":false}`) }},
		{"body missing", func(q *request) { q.raw = nil }},
		{"time changed", func(q *request) { q.r.Header.Set("X-Mirror-Time", "1700000000001") }},
		{"time missing", func(q *request) { q.r.Header.Del("X-Mirror-Time") }},
		{"signature missing", func(q *request) { q.r.Header.Del("X-Mirror-Signature") }},
		{"signature malformed", func(q *request) { q.r.Header.Set("X-Mirror-Signature", "%%%") }},
		{"signature truncated", func(q *request) {
			q.r.Header.Set("X-Mirror-Signature", base64.StdEncoding.EncodeToString([]byte("short")))
		}},
		{"token missing", func(q *request) { q.r.Header.Del("Authorization") }},
		{"token changed", func(q *request) { q.r.Header.Set("Authorization", "Bearer another-token") }},
		{"auth scheme changed", func(q *request) { q.r.Header.Set("Authorization", "Basic test-mirror-token") }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			q := newRequest()
			tc.edit(q)
			if m.authorized(q, n.Public, record) {
				t.Fatal("accepted a changed request")
			}
		})
	}
	for _, offset := range []int64{-300001, -300000, 300000, 300001} {
		t.Run(fmt.Sprintf("clock offset %d", offset), func(t *testing.T) {
			q := newRequest()
			q.now = now + offset
			want := offset >= -300000 && offset <= 300000
			if got := m.authorized(q, n.Public, record); got != want {
				t.Fatalf("authorized = %v, want %v", got, want)
			}
		})
	}
	legacy := newRequest()
	legacyToken := base64.RawURLEncoding.EncodeToString(make([]byte, 32))
	legacy.r.Header.Set("Authorization", "Bearer "+legacyToken)
	if m.authorized(legacy, n.Public, M{"token": sha(legacyToken)}) {
		t.Fatal("accepted UUID-preissued credential with matching digest")
	}
	q := newRequest()
	q.r.Header.Del("Authorization")
	s.C.Mirror.RequireAuth = false
	if !m.authorized(q, n.Public, nil) {
		t.Fatal("signature-only mode rejected a valid signature")
	}
	q.raw = []byte(`{}`)
	if m.authorized(q, n.Public, nil) {
		t.Fatal("signature-only mode bypassed signature verification")
	}
}

func TestMirrorClientSignedHeaders(t *testing.T) {
	n, err := loadNode(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	s := &Server{C: Defaults()}
	s.C.Mirror.PrimaryURL = "https://primary.example"
	s.C.Mirror.Token = "test-mirror-token"
	for _, tc := range []struct {
		name, origin, route, method, body, auth string
	}{
		{"read", s.C.Mirror.PrimaryURL, "/api/mirror/changes?epoch=x&cursor=9", "GET", "null", "Bearer test-mirror-token"},
		{"write", s.C.Mirror.PrimaryURL, "/api/mirror/upload", "POST", `{"text":"镜像 <a>&\n"}`, "Bearer test-mirror-token"},
		{"challenge", s.C.Mirror.PrimaryURL, "/api/mirror/challenge?nonce=test", "GET", "null", ""},
		{"other mirror", "https://other.example", "/api/mirror/challenge?nonce=test", "GET", "null", ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			called := false
			m := mirrorService{s: s, node: n, client: &http.Client{Transport: roundTrip(func(r *http.Request) (*http.Response, error) {
				called = true
				if r.Method != tc.method || r.URL.RequestURI() != tc.route || r.Header.Get("Authorization") != tc.auth || r.Header.Get("X-Mirror-ID") != n.ID {
					t.Error("incorrect signed request headers")
				}
				raw, err := io.ReadAll(r.Body)
				if err != nil {
					t.Error(err)
				}
				if tc.method == "POST" && (string(raw) != tc.body || r.Header.Get("Content-Type") != "application/json") {
					t.Errorf("incorrect request body: %s", raw)
				}
				if tc.method == "GET" && len(raw) != 0 {
					t.Error("GET request has a body")
				}
				ts := r.Header.Get("X-Mirror-Time")
				if _, err := strconv.ParseInt(ts, 10, 64); err != nil || len(ts) != 13 {
					t.Errorf("invalid signature timestamp %q", ts)
				}
				sig, err := base64.StdEncoding.DecodeString(r.Header.Get("X-Mirror-Signature"))
				want := fmt.Sprintf(`[%q,%q,%q,%s]`, tc.method, tc.route, ts, tc.body)
				if err != nil || !ed25519.Verify(n.key.Public().(ed25519.PublicKey), []byte(want), sig) {
					t.Error("outbound signature does not authenticate the request")
				}
				return jsonReply(M{"ok": true}), nil
			})}}
			var body any
			if tc.method == "POST" {
				body = json.RawMessage(tc.body)
			}
			if _, err := m.call(t.Context(), tc.origin, tc.route, body, nil, 0); err != nil {
				t.Fatal(err)
			}
			if !called {
				t.Fatal("request was not sent")
			}
		})
	}
}
