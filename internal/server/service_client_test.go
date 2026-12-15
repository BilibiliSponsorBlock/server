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
)

func TestServiceURLValidation(t *testing.T) {
	for _, v := range []string{"https://s3.us-west-2.amazonaws.com", "https://account.r2.cloudflarestorage.com", "https://storage.example.org:9443/base/", "http://127.0.0.1:9000"} {
		if !validServiceURL(v) {
			t.Fatalf("valid service rejected: %q", v)
		}
	}
	for _, v := range []string{"http://storage.example.org", "https://user@example.org", "https://example.org?token=abc", "https://example.org:0", "https://example.org:65536", "https://example.org#fragment", "https://example.org/a/%2e%2e/", "//example.org", "https://"} {
		if validServiceURL(v) {
			t.Fatalf("invalid service accepted: %q", v)
		}
	}
}

func TestS3ConfigEnvironment(t *testing.T) {
	want := S3Config{Enabled: true, Endpoint: "https://env.example.org", Bucket: "env-bucket", Path: "env-backups", Region: "us-east-1", AccessKeyID: "env-key", SecretAccessKey: uuid(), ZipPassword: uuid()}
	t.Setenv("dumpDatabase_enabled", "true")
	for key, value := range map[string]string{
		"enabled": "true", "endpoint": want.Endpoint, "bucket": want.Bucket,
		"path": want.Path, "region": want.Region, "accessKeyId": want.AccessKeyID,
		"secretAccessKey": want.SecretAccessKey, "zipPassword": want.ZipPassword,
	} {
		t.Setenv("dumpDatabase_s3Upload_"+key, value)
	}
	for _, tc := range []struct{ name, source string }{
		{"environment_only", `{}`},
		{"override_file", `{
			dumpDatabase: {
				enabled: false,
				s3Upload: {
					enabled: false, endpoint: 'https://file.example.org',
					bucket: 'file-bucket', path: 'file-backups', region: 'us-west-2',
					accessKeyId: 'file-key', secretAccessKey: 'file-secret', zipPassword: 'file-password',
				},
			},
		}`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			file := filepath.Join(t.TempDir(), "settings.json5")
			if err := os.WriteFile(file, []byte(tc.source), 0600); err != nil {
				t.Fatal(err)
			}
			got, err := Load(file)
			if err != nil {
				t.Fatal(err)
			}
			if !got.DumpDatabase.Enabled || got.DumpDatabase.S3Upload != want {
				t.Fatal("S3 settings did not use the environment overrides")
			}
		})
	}
	file := filepath.Join(t.TempDir(), "settings.json5")
	if err := os.WriteFile(file, []byte(`{}`), 0600); err != nil {
		t.Fatal(err)
	}
	for key, value := range map[string]string{
		"enabled": "not-a-boolean", "endpoint": "http://storage.example.org",
		"bucket": "invalid/bucket", "path": "../outside", "zipPassword": "",
	} {
		t.Run("invalid_"+key, func(t *testing.T) {
			t.Setenv("dumpDatabase_s3Upload_"+key, value)
			if _, err := Load(file); err == nil {
				t.Fatal("invalid S3 environment setting accepted")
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
	password := uuid()
	archive := filepath.Join(t.TempDir(), "database-test.dump")
	source := bytes.Repeat([]byte("synthetic data"), 24000)
	if err := os.WriteFile(archive, source, 0600); err != nil {
		t.Fatal(err)
	}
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
