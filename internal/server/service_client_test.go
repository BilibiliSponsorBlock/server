package server

import (
	"bytes"
	"context"
	"crypto/x509"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestTrustedServiceConfig(t *testing.T) {
	for _, v := range []string{"https://s3.us-west-2.amazonaws.com", "https://account.r2.cloudflarestorage.com", "https://counter.example.org:9443/base/", "http://127.0.0.1:9000"} {
		if !validServiceURL(v) {
			t.Fatalf("valid service rejected: %q", v)
		}
	}
	for _, v := range []string{"http://counter.example.org", "https://user@example.org", "https://example.org?token=abc", "https://example.org:0", "https://example.org:65536", "https://example.org#fragment", "https://example.org/a/%2e%2e/", "//example.org", "https://"} {
		if validServiceURL(v) {
			t.Fatalf("invalid service accepted: %q", v)
		}
	}
	file := filepath.Join(t.TempDir(), "settings.json")
	cfg := M{"globalSalt": uuid(), "userCounterURL": "https://counter.example.org/base", "dumpDatabase": M{"enabled": true, "s3Upload": M{"enabled": true, "endpoint": "https://s3.us-west-2.amazonaws.com", "bucket": "test-bucket", "path": "daily", "region": "us-west-2", "accessKeyId": "fixture", "secretAccessKey": uuid(), "zipPassword": uuid()}}}
	if err := os.WriteFile(file, encode(cfg), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := Load(file); err != nil {
		t.Fatal(err)
	}
	for key, val := range map[string]string{"userCounterURL": "https://other.example.org", "dumpDatabase_s3Upload_endpoint": "https://other.example.org", "dumpDatabase_s3Upload_bucket": "another-bucket", "dumpDatabase_s3Upload_path": "other"} {
		t.Run(key, func(t *testing.T) {
			t.Setenv(key, val)
			if _, err := Load(file); err == nil {
				t.Fatal("destination overridden")
			}
		})
	}
}

// httptest's TLS certificate covers example.com. Route every dial directly to
// the fixture and trust only its certificate, without disabling verification.
func testTLSClient(t *testing.T, server *httptest.Server, endpoint string) *http.Client {
	t.Helper()
	client, err := serviceClient(endpoint)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(client.CloseIdleConnections)
	tr := client.Transport.(*originTransport)
	roots := x509.NewCertPool()
	roots.AddCert(server.Certificate())
	tr.TLSClientConfig.RootCAs = roots
	tr.DialContext = func(ctx context.Context, network, address string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "tcp", server.Listener.Addr().String())
	}
	return client
}

func TestHTTPSIntegrations(t *testing.T) {
	const endpoint = "https://example.com:9443"
	const testIP = "192.0.2.18"
	salt, password := uuid(), uuid()
	archive := filepath.Join(t.TempDir(), "database-test.dump")
	source := bytes.Repeat([]byte("synthetic data"), 24000)
	if err := os.WriteFile(archive, source, 0600); err != nil {
		t.Fatal(err)
	}
	received := make(chan string, 1)
	var puts, unexpected atomic.Int32
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.TLS == nil || r.Host != "example.com:9443" {
			t.Error("wrong TLS origin")
		}
		switch r.URL.Path {
		case "/test-bucket/daily/database-test.dump.zip":
			puts.Add(1)
			if r.Method != "PUT" || !strings.HasPrefix(r.Header.Get("Authorization"), "AWS4-HMAC-SHA256 ") {
				t.Error("unsigned ZIP")
			}
			b, err := io.ReadAll(r.Body)
			if err != nil {
				t.Error(err)
				return
			}
			plain, err := decryptTestArchive(b, filepath.Base(archive), password)
			if err != nil || !bytes.Equal(plain, source) {
				t.Error("encrypted ZIP mismatch", err)
			}
		case "/counter/api/v1/addIP":
			if r.Method != "POST" || r.ContentLength != 0 || r.Header.Get("Authorization") != "" || r.Header.Get("X-Forwarded-For") != "" {
				t.Error("unexpected counter request")
			}
			received <- r.URL.RawQuery
		case "/redirect":
			http.Redirect(w, r, "/unexpected", http.StatusTemporaryRedirect)
		default:
			unexpected.Add(1)
			w.WriteHeader(400)
		}
	}))
	defer server.Close()
	client := testTLSClient(t, server, endpoint)
	cfg := S3Config{Enabled: true, Endpoint: endpoint, Region: "us-west-2", Bucket: "test-bucket", Path: "daily", AccessKeyID: "fixture", SecretAccessKey: uuid(), ZipPassword: password}
	if err := cfg.validate(); err != nil {
		t.Fatal(err)
	}
	if err := cfg.uploadEncrypted(t.Context(), archive, client); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	s := &Server{ctx: ctx, samples: make(chan string, 1), C: Config{UserCounterURL: endpoint + "/counter", UserCounterRatio: 1, GlobalSalt: salt}}
	s.run(func() { s.runUserCounter(client) })
	defer func() { cancel(); s.wg.Wait() }()
	s.sampleUser(testIP)
	select {
	case query := <-received:
		if query != "hashedIP="+sha(testIP+salt) {
			t.Fatal("wrong counter digest")
		}
	case <-time.After(3 * time.Second):
		t.Fatal("missing counter request")
	}
	res, err := client.Get(endpoint + "/redirect")
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if res.StatusCode != 307 {
		t.Fatal("redirect followed")
	}
	for _, other := range []string{"https://other.example.org:9443/", "https://example.com:443/", "http://example.com:9443/"} {
		if r, err := client.Get(other); err == nil {
			r.Body.Close()
			t.Fatal("accepted origin change")
		}
	}
	if puts.Load() != 1 || unexpected.Load() != 0 {
		t.Fatal("unexpected requests")
	}
}
