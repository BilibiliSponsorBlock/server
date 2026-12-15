package server

import (
	"bytes"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestAdminBackups(t *testing.T) {
	s := redisFixture(t)
	raw, digest := NewAdminID()
	s.C.AdminUserID = digest
	adminCall(t, s, "backups", nil, nil, 401)
	adminCall(t, s, "backup", M{}, nil, 401)
	grant := adminGrantCookie(t, adminCall(t, s, "verify", M{"adminUserID": raw}, nil, 200), "bsb_primary_setup", setupLifetime)
	cookie := adminGrantCookie(t, adminCall(t, s, "setup", M{"password": adminSecret()}, grant, 200), "bsb_primary_session", adminLifetime)
	get := func() M {
		t.Helper()
		data := adminCall(t, s, "backups", nil, cookie, 200).Body.String()
		for _, secret := range []string{"includedTransactions", "internal.dump", "sha256", "zipPassword", s.C.DumpDatabase.S3Upload.SecretAccessKey, filepath.Base(filepath.Dir(s.C.Mirror.BackupDirectory))} {
			if secret != "" && strings.Contains(data, secret) {
				t.Fatal("backup API disclosed private data")
			}
		}
		return parsed[M](t, data)
	}
	wait := func(want string) M {
		t.Helper()
		deadline := time.Now().Add(15 * time.Second)
		for s.mirror.backingUp.Load() && time.Now().Before(deadline) {
			time.Sleep(10 * time.Millisecond)
		}
		data := get()
		if data["busy"] != false || data["job"].(M)["state"] != want {
			t.Fatal("unexpected job", data["job"])
		}
		return data
	}
	if get()["enabled"] != false {
		t.Fatal("test mode allowed mirror backups")
	}
	adminCall(t, s, "backup", M{}, cookie, 409)
	adminCall(t, s, "backups?page=0", nil, cookie, 400)
	adminCall(t, s, "backup", M{"endpoint": "https://example.test"}, cookie, 400)
	s.C.Mode = "production"
	s.C.Mirror.Enabled = true
	s.mirror.node.ID = uuid()
	if err := s.mirror.setup(); err != nil {
		t.Fatal(err)
	}
	if data := get(); data["available"] != false || data["current"] != nil {
		t.Fatal("unexpected initial snapshot")
	}
	store(s.ctx, s.db, "published", "9007199254740993")
	adminCall(t, s, "backup", M{}, cookie, 202)
	local := wait("done")
	current := local["current"].(M)
	if local["available"] != true || current["complete"] != true || current["s3"] != "disabled" || current["cursor"] != "9007199254740993" {
		t.Fatal("local snapshot metadata", current)
	}
	store(s.ctx, s.db, "requiresSnapshot", true)
	if get()["available"] != false {
		t.Fatal("stale snapshot advertised")
	}
	type upload struct {
		name string
		data []byte
	}
	sent := make(chan upload, 2)
	release := make(chan struct{})
	endpoint := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, err := io.ReadAll(r.Body)
		if err != nil || r.Method != "PUT" {
			t.Error("invalid upload")
		}
		sent <- upload{strings.TrimSuffix(path.Base(r.URL.Path), ".zip"), b}
		select {
		case <-release:
		case <-r.Context().Done():
			return
		}
		if strings.Contains(r.URL.Path, "/fail/") {
			w.WriteHeader(403)
		}
	}))
	defer endpoint.Close()
	defer close(release)
	d := &s.C.DumpDatabase
	d.Enabled = true
	d.S3Upload = S3Config{Enabled: true, Endpoint: endpoint.URL, Bucket: "test-bucket", Region: "us-east-1", AccessKeyID: "test", SecretAccessKey: uuid(), ZipPassword: uuid()}
	stage := backupTempRoot(t)
	adminCall(t, s, "backup", M{}, cookie, 202)
	var obj upload
	select {
	case obj = <-sent:
	case <-time.After(15 * time.Second):
		t.Fatal("missing upload")
	}
	if data := get(); data["busy"] != true || data["current"].(M)["s3"] != "uploading" {
		t.Fatal("upload phase missing")
	}
	adminCall(t, s, "backup", M{}, cookie, 409)
	s.mirror.scheduleBackup()
	release <- struct{}{}
	both := wait("done")
	copy := both["current"].(M)
	if copy["s3"] != "uploaded" || both["available"] != true || len(both["items"].([]any)) != 1 {
		t.Fatal("missing upload or history")
	}
	plain, err := decryptTestArchive(obj.data, obj.name, d.S3Upload.ZipPassword)
	if err != nil {
		t.Fatal(err)
	}
	file, err := os.ReadFile(filepath.Join(s.C.Mirror.BackupDirectory, str(copy, "id"), "internal.dump"))
	if err != nil || !bytes.Equal(plain, file) {
		t.Fatal("S3 archive does not match retained dump")
	}
	assertBackupTempEmpty(t, stage)
	d.S3Upload.Path = "fail"
	adminCall(t, s, "backup", M{}, cookie, 202)
	select {
	case <-sent:
	case <-time.After(15 * time.Second):
		t.Fatal("missing failed upload")
	}
	release <- struct{}{}
	partial := wait("partial")
	latest := partial["current"].(M)
	if partial["available"] != true || latest["s3"] != "failed" || latest["complete"] != true || partial["items"].([]any)[0].(M)["s3"] != "uploaded" {
		t.Fatal("incorrect partial failure or previous result")
	}
	if err := os.Remove(filepath.Join(s.C.Mirror.BackupDirectory, str(latest, "id"), "business.sql.gz")); err != nil {
		t.Fatal(err)
	}
	if data := get(); data["available"] != false || data["current"].(M)["complete"] != false {
		t.Fatal("missing file advertised")
	}

	// Older records have no cursor or upload result. Only local records belong
	// in history, and a failed new export must leave the current ID unchanged.
	for i := range 4 {
		id := uuid()
		store(s.ctx, s.db, managedPrefix+id, M{"id": id, "owner": s.mirror.node.ID, "created": iso(int64(i))})
	}
	foreign := uuid()
	store(s.ctx, s.db, managedPrefix+foreign, M{"id": foreign, "owner": uuid(), "created": iso(time.Now().UnixMilli())})
	if data := get(); data["hasMore"] != true || len(data["items"].([]any)) != 5 {
		t.Fatal("history not paginated")
	}
	page := parsed[M](t, adminCall(t, s, "backups?page=2", nil, cookie, 200).Body.String())
	items := page["items"].([]any)
	if len(items) != 1 || items[0].(M)["s3"] != "unknown" || items[0].(M)["cursor"] != nil || page["hasMore"] != false {
		t.Fatal("incorrect legacy history or another node's record returned")
	}
	store(s.ctx, s.db, "captureDisabled", true)
	adminCall(t, s, "backup", M{}, cookie, 202)
	if data := wait("failed"); data["current"].(M)["id"] != latest["id"] {
		t.Fatal("failed export replaced existing snapshot")
	}
}
