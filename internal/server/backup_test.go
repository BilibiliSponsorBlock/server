package server

import (
	"bytes"
	"errors"
	"github.com/lib/pq"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	osexec "os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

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
			w.WriteHeader(403)
			return
		}
		w.WriteHeader(200)
	}))
	defer endpoint.Close()
	d := &s.C.DumpDatabase
	d.Enabled = true
	d.AppExportPath = t.TempDir()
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
	files, err := os.ReadDir(d.AppExportPath)
	if err != nil || len(files) != 1 {
		t.Fatal(err, files)
	}
	name := files[0].Name()

	if obj.path != "/test-bucket/archive/"+name+".zip" {
		t.Fatal(obj.path)
	}
	if _, err := decryptTestArchive(obj.body, name, "wrong"); err == nil {
		t.Fatal("wrong password accepted")
	}
	plain, err := decryptTestArchive(obj.body, name, password)
	if err != nil {
		t.Fatal(err)
	}
	local, err := os.ReadFile(filepath.Join(d.AppExportPath, name))
	if err != nil || !bytes.Equal(plain, local) {
		t.Fatal("ZIP content mismatch", err)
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
	if one(s.ctx, restored, `SELECT 1 FROM public."sponsorTimes" WHERE "UUID"=$1`, key) == nil || str(one(s.ctx, restored, `SELECT value FROM private.config WHERE key='version'`), "value") != "22" {
		t.Fatal("restored database mismatch")
	}
	d.S3Upload.Path = "fail"
	if err := Manage(s.C, []string{"backup"}); err == nil || !strings.Contains(err.Error(), "403") {
		t.Fatal("expected upload error", err)
	}
	files, err = os.ReadDir(d.AppExportPath)
	if err != nil || len(files) != 2 {
		t.Fatal("local retention", err, files)
	}
	for _, f := range files {
		if !strings.HasSuffix(f.Name(), ".dump") {
			t.Fatal("temporary ZIP remains")
		}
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
	d := &s.C.DumpDatabase
	d.Enabled = true
	d.AppExportPath = t.TempDir()
	dir := s.C.Mirror.BackupDirectory
	makeSnapshot := func() string {
		t.Helper()
		if err := s.mirror.backup(s.ctx); err != nil {
			t.Fatal(err)
		}
		return str(state(s.ctx, s.db, "snapshot").(M), "id")
	}
	first, modified, current := makeSnapshot(), makeSnapshot(), makeSnapshot()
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
	if !exists(first) {
		t.Fatal("cleanup not enabled")
	}
	s.C.Mirror.CleanupManagedBackups = true
	run(1)
	if !exists(first) {
		t.Fatal("premature expiration")
	}
	run(10)
	if exists(first) || !exists(modified) || !exists(current) || !exists(foreign) {
		t.Fatal("incorrect retention selection")
	}
	files, err := os.ReadDir(d.AppExportPath)
	if err != nil || len(files) != 3 {
		t.Fatal("dated archive was removed", err)
	}
	for _, f := range files {
		st, err := f.Info()
		if err != nil || st.Size() == 0 {
			t.Fatal("damaged dated archive", err)
		}
	}
}
