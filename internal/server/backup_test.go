package server

import (
	"bytes"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	osexec "os/exec"
	"path"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/lib/pq"
	"github.com/yeka/zip"
)

func decryptTestArchive(data []byte, name, password string) ([]byte, error) {
	archive, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		return nil, err
	}
	if len(archive.File) != 1 || archive.File[0].Name != name || !archive.File[0].IsEncrypted() {
		return nil, errors.New("expected one encrypted file")
	}
	f := archive.File[0]
	f.SetPassword(password)
	r, err := f.Open()
	if err != nil {
		return nil, err
	}
	defer r.Close()
	return io.ReadAll(r)
}

// Call after fixture setup and other t.TempDir calls so only backup staging uses this root.
func backupTempRoot(t *testing.T) string {
	t.Helper()
	root := t.TempDir()
	for _, key := range []string{"TMPDIR", "TMP", "TEMP"} {
		t.Setenv(key, root)
	}
	if got := filepath.Clean(os.TempDir()); got != filepath.Clean(root) {
		t.Fatalf("temporary directory = %q, want %q", got, root)
	}
	return root
}

func assertBackupTempEmpty(t *testing.T, root string) {
	t.Helper()
	files, err := os.ReadDir(root)
	if err != nil || len(files) != 0 {
		t.Fatalf("temporary backup remains: %v, %v", files, err)
	}
}

func TestS3UploadBackupCleanup(t *testing.T) {
	for _, tc := range []struct {
		name      string
		status    int
		enabled   bool
		wantError string
	}{
		{"success", http.StatusOK, true, ""},
		{"failure", http.StatusForbidden, true, "403"},
		{"disabled", http.StatusForbidden, false, "disabled"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			stage := t.TempDir()
			archive := filepath.Join(stage, "database-test.dump")
			snapshot := filepath.Join(t.TempDir(), "internal.dump")
			source := bytes.Repeat([]byte("synthetic backup data\n"), 512)
			if err := os.WriteFile(snapshot, source, 0600); err != nil {
				t.Fatal(err)
			}
			if err := os.Link(snapshot, archive); err != nil {
				t.Logf("hard links unavailable; checking independent files: %v", err)
				if err := os.WriteFile(archive, source, 0600); err != nil {
					t.Fatal(err)
				}
			}
			other := filepath.Join(stage, "unrelated.dump")
			if err := os.WriteFile(other, []byte("keep"), 0600); err != nil {
				t.Fatal(err)
			}
			password := uuid()
			sent := make(chan []byte, 1)
			endpoint := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				data, err := io.ReadAll(r.Body)
				if err != nil || r.Method != "PUT" || r.URL.Path != "/test-bucket/archive/database-test.dump.zip" || r.ContentLength != int64(len(data)) || r.Header.Get("Content-Type") != "application/zip" || !strings.HasPrefix(r.Header.Get("Authorization"), "AWS4-HMAC-SHA256 ") {
					t.Error("invalid signed S3 request", err)
				}
				sent <- data
				w.WriteHeader(tc.status)
			}))
			defer endpoint.Close()
			cfg := S3Config{Enabled: tc.enabled, Region: "us-east-1", Endpoint: endpoint.URL, Bucket: "test-bucket", Path: "archive", AccessKeyID: "test", SecretAccessKey: uuid(), ZipPassword: password}
			err := cfg.uploadBackup(t.Context(), archive)
			if tc.wantError == "" {
				if err != nil {
					t.Fatal(err)
				}
				if _, err := os.Stat(archive); !errors.Is(err, os.ErrNotExist) {
					t.Fatal("uploaded archive remains", err)
				}
			} else {
				if err == nil || !strings.Contains(err.Error(), tc.wantError) {
					t.Fatalf("expected upload error containing %q, got %v", tc.wantError, err)
				}
				retained, err := os.ReadFile(archive)
				if err != nil || !bytes.Equal(retained, source) {
					t.Fatal("failed upload did not retain original archive", err)
				}
			}
			select {
			case data := <-sent:
				if !tc.enabled {
					t.Fatal("disabled S3 configuration uploaded an archive")
				}
				plain, err := decryptTestArchive(data, filepath.Base(archive), password)
				if err != nil || !bytes.Equal(plain, source) {
					t.Fatal("uploaded ZIP content mismatch", err)
				}
			default:
				if tc.enabled {
					t.Fatal("S3 upload missing")
				}
			}
			preserved, err := os.ReadFile(snapshot)
			if err != nil || !bytes.Equal(preserved, source) {
				t.Fatal("snapshot changed during upload cleanup", err)
			}
			preserved, err = os.ReadFile(other)
			if err != nil || string(preserved) != "keep" {
				t.Fatal("unrelated archive changed during upload cleanup", err)
			}
			files, err := os.ReadDir(stage)
			if err != nil {
				t.Fatal(err)
			}
			for _, f := range files {
				if f.Name() != "unrelated.dump" && !(tc.wantError != "" && f.Name() == filepath.Base(archive)) {
					t.Fatalf("temporary file remains after upload: %s", f.Name())
				}
			}
		})
	}
}

func TestEncryptedBackup(t *testing.T) {
	s := fixture(t)
	key := seed(t, s, "backup-test")
	password := uuid()
	type upload struct {
		path string
		body []byte
	}
	sent := make(chan upload, 3)
	endpoint := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		data, err := io.ReadAll(r.Body)
		if err != nil || r.Method != "PUT" || r.ContentLength != int64(len(data)) || r.Header.Get("Content-Type") != "application/zip" || !strings.HasPrefix(r.Header.Get("Authorization"), "AWS4-HMAC-SHA256 ") {
			t.Error("invalid signed S3 request")
		}
		if strings.Contains(r.URL.String(), password) || bytes.Contains(data, []byte(password)) || bytes.Contains(data, []byte("PGDMP")) {
			t.Error("ZIP contains plaintext")
		}
		sent <- upload{r.URL.Path, data}
		if strings.HasPrefix(r.URL.Path, "/test-bucket/fail/") {
			w.WriteHeader(http.StatusForbidden)
			return
		}
		w.WriteHeader(http.StatusOK)
	}))
	defer endpoint.Close()
	d := &s.C.DumpDatabase
	d.Enabled = true
	d.S3Upload = S3Config{Enabled: true, Region: "us-east-1", Endpoint: endpoint.URL, Bucket: "test-bucket", Path: "/archive/", AccessKeyID: "test", SecretAccessKey: uuid()}
	if s.C.Validate() == nil {
		t.Fatal("empty password accepted")
	}
	settings := filepath.Join(t.TempDir(), "config.json")
	if err := os.WriteFile(settings, encode(M{"dumpDatabase": M{"enabled": true, "s3Upload": M{"enabled": true, "zipPassword": password, "accessKeyId": "test", "secretAccessKey": uuid(), "endpoint": endpoint.URL, "bucket": "test-bucket", "region": "us-east-1", "path": "/archive/"}}}), 0600); err != nil {
		t.Fatal(err)
	}
	loaded, err := Load(settings)
	if err != nil {
		t.Fatal(err)
	}
	d.S3Upload = loaded.DumpDatabase.S3Upload
	root := backupTempRoot(t)
	s.mirror.scheduleBackup()
	s.mirror.scheduleBackup()
	var obj upload
	select {
	case obj = <-sent:
	case <-time.After(10 * time.Second):
		t.Fatal("scheduled backup missing")
	}
	deadline := time.Now().Add(5 * time.Second)
	for s.mirror.backingUp.Load() && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	if s.mirror.backingUp.Load() {
		t.Fatal("backup did not complete")
	}
	assertBackupTempEmpty(t, root)
	name := strings.TrimSuffix(path.Base(obj.path), ".zip")
	if obj.path != "/test-bucket/archive/"+name+".zip" || !strings.HasPrefix(name, "database-") || !strings.HasSuffix(name, ".dump") {
		t.Fatal(obj.path)
	}
	if _, err := decryptTestArchive(obj.body, name, "wrong"); err == nil {
		t.Fatal("wrong password accepted")
	}
	plain, err := decryptTestArchive(obj.body, name, password)
	if err != nil {
		t.Fatal(err)
	}
	cmd := osexec.CommandContext(s.ctx, "pg_restore", "--list")
	cmd.Stdin = bytes.NewReader(plain)
	if data, err := cmd.Output(); err != nil || !bytes.Contains(data, []byte("TABLE DATA public sponsorTimes")) {
		t.Fatal("pg_restore verification failed", err)
	}
	// Restore only into a newly created database on the isolated fixture cluster.
	target := s.C.Postgres
	target.DB = "bsb_test_restore_" + sha(uuid())[:12]
	exec(s.ctx, s.db, "CREATE DATABASE "+pq.QuoteIdentifier(target.DB))
	restore := osexec.CommandContext(s.ctx, "pg_restore", "--exit-on-error", "--no-owner", "--no-acl", "--dbname", target.DB)
	restore.Env = append(os.Environ(), "PGHOST="+target.Host, "PGPORT="+text(target.Port), "PGUSER="+target.User, "PGPASSWORD="+target.Password, "PGSSLMODE="+target.SSLMode)
	restore.Stdin = bytes.NewReader(plain)
	if out, err := restore.CombinedOutput(); err != nil {
		t.Fatalf("restore failed %v %.300s", err, out)
	}
	restored, err := openPool(target, true)
	if err != nil {
		t.Fatal(err)
	}
	defer restored.Close()
	if one(s.ctx, restored, `SELECT 1 FROM public."sponsorTimes" WHERE "UUID"=$1`, key) == nil || str(one(s.ctx, restored, `SELECT value FROM private.config WHERE key='version'`), "value") != "24" {
		t.Fatal("restored database mismatch")
	}
	d.S3Upload.Path = "fail"
	uploadErr := ManualBackup(s.C)
	if uploadErr == nil || !strings.Contains(uploadErr.Error(), "403") {
		t.Fatal("expected upload error", uploadErr)
	}
	dirs, err := os.ReadDir(root)
	if err != nil || len(dirs) != 1 || !dirs[0].IsDir() || !strings.HasPrefix(dirs[0].Name(), "bsb-backup-") {
		t.Fatal("expected one retained backup directory", err, dirs)
	}
	dir := filepath.Join(root, dirs[0].Name())
	files, err := os.ReadDir(dir)
	if err != nil || len(files) != 1 || files[0].IsDir() || !strings.HasSuffix(files[0].Name(), ".dump") {
		t.Fatal("failed backup must retain only its dump", err, files)
	}
	archive := filepath.Join(dir, files[0].Name())
	if !strings.Contains(uploadErr.Error(), archive) {
		t.Fatalf("upload error does not report retained archive %q: %v", archive, uploadErr)
	}
	local, err := os.ReadFile(archive)
	if err != nil {
		t.Fatal(err)
	}
	select {
	case failed := <-sent:
		if failed.path != "/test-bucket/fail/"+files[0].Name()+".zip" {
			t.Fatal(failed.path)
		}
		plain, err := decryptTestArchive(failed.body, files[0].Name(), password)
		if err != nil || !bytes.Equal(plain, local) {
			t.Fatal("retained archive differs from failed upload", err)
		}
	default:
		t.Fatal("failed upload missing")
	}
}

func TestManagedRetention(t *testing.T) {
	s := fixture(t)
	s.C.Mode = "production"
	s.C.Mirror.Enabled = true
	s.mirror.node.ID = uuid()
	if err := s.mirror.setup(); err != nil {
		t.Fatal(err)
	}
	type upload struct {
		path string
		body []byte
	}
	sent := make(chan upload, 1)
	endpoint := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		data, err := io.ReadAll(r.Body)
		if err != nil || r.Method != "PUT" || r.Header.Get("Content-Type") != "application/zip" {
			t.Error("invalid S3 request", err)
		}
		sent <- upload{r.URL.Path, data}
		w.WriteHeader(http.StatusOK)
	}))
	defer endpoint.Close()
	d := &s.C.DumpDatabase
	d.Enabled = true
	d.S3Upload = S3Config{Enabled: true, Region: "us-east-1", Endpoint: endpoint.URL, Bucket: "test-bucket", Path: "snapshots", AccessKeyID: "test", SecretAccessKey: uuid(), ZipPassword: uuid()}
	root := backupTempRoot(t)
	dir := s.C.Mirror.BackupDirectory
	dumps := make(map[string][]byte)
	assertSnapshot := func(id string) {
		t.Helper()
		local, err := os.ReadFile(filepath.Join(dir, id, "internal.dump"))
		if err != nil || !bytes.Equal(local, dumps[id]) {
			t.Fatalf("snapshot %s dump missing or changed: %v", id, err)
		}
	}
	makeSnapshot := func() string {
		t.Helper()
		if err := s.mirror.backup(s.ctx); err != nil {
			t.Fatal(err)
		}
		id := str(state(s.ctx, s.db, "snapshot").(M), "id")
		select {
		case obj := <-sent:
			name := strings.TrimSuffix(path.Base(obj.path), ".zip")
			if obj.path != "/test-bucket/snapshots/"+name+".zip" || !strings.HasPrefix(name, "database-") || !strings.HasSuffix(name, ".dump") {
				t.Fatal(obj.path)
			}
			plain, err := decryptTestArchive(obj.body, name, d.S3Upload.ZipPassword)
			if err != nil {
				t.Fatal(err)
			}
			dumps[id] = plain
		default:
			t.Fatal("snapshot upload missing")
		}
		assertSnapshot(id)
		assertBackupTempEmpty(t, root)
		return id
	}
	first, modified, current := makeSnapshot(), makeSnapshot(), makeSnapshot()
	for _, id := range []string{first, modified, current} {
		assertSnapshot(id)
	}
	foreign := uuid()
	if err := os.Mkdir(filepath.Join(dir, foreign), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, modified, "manifest.json"), []byte("changed"), 0600); err != nil {
		t.Fatal(err)
	}
	run := func(days int) {
		t.Helper()
		if err := s.mirror.pruneSnapshots(s.ctx, s.db, time.Now().AddDate(0, 0, days)); err != nil {
			t.Fatal(err)
		}
	}
	exists := func(id string) bool { _, err := os.Stat(filepath.Join(dir, id)); return err == nil }
	run(10)
	assertSnapshot(first)
	s.C.Mirror.CleanupManagedBackups = true
	run(1)
	assertSnapshot(first)
	run(10)
	if exists(first) || !exists(modified) || !exists(current) || !exists(foreign) {
		t.Fatal("incorrect retention selection")
	}
	assertSnapshot(modified)
	assertSnapshot(current)
	assertBackupTempEmpty(t, root)
}

func TestMultipartBackup(t *testing.T) {
	archive := filepath.Join(t.TempDir(), "test.gz")
	f, err := os.Create(archive)
	if err != nil {
		t.Fatal(err)
	}
	if err := f.Truncate(17 << 20); err != nil {
		t.Fatal(err)
	}
	f.Close()
	for _, fail := range []bool{false, true} {
		var parts int
		var aborted, completed bool
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch {
			case r.URL.Query().Has("uploads"):
				io.WriteString(w, "<InitiateMultipartUploadResult><UploadId>test</UploadId></InitiateMultipartUploadResult>")
			case r.Method == "PUT":
				parts++
				io.Copy(io.Discard, r.Body)
				if fail {
					w.WriteHeader(400)
					return
				}
				w.Header().Set("ETag", `"part"`)
			case r.Method == "DELETE":
				aborted = true
				w.WriteHeader(204)
			case r.Method == "POST":
				completed = true
				io.WriteString(w, "<CompleteMultipartUploadResult><ETag>done</ETag></CompleteMultipartUploadResult>")
			}
		}))
		c := S3Config{Endpoint: srv.URL, Bucket: "test", Region: "us-east-1", AccessKeyID: "test", SecretAccessKey: "test", ZipPassword: "test-password"}
		err := c.uploadEncrypted(t.Context(), archive, srv.Client())
		srv.Close()
		if (err != nil) != fail || aborted != fail || completed == fail || !fail && parts != 2 {
			t.Fatal(err, parts, aborted, completed)
		}
	}
}
