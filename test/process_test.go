package test

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/BilibiliSponsorBlock/server/internal/server"
	"github.com/lib/pq"
	"github.com/redis/go-redis/v9"
)

// These tests execute the actual CLI and send HTTP requests over TCP. Database
// tests require BSB_GO_TEST=1 and disposable loopback PostgreSQL/Redis services.
// BSB_TEST_REDIS_DB (default 11) must be empty and reserved for this suite.
// BSB_TEST_BINARY optionally supplies an already-built executable; otherwise it
// is built once, on demand. The suite never invokes Node or builds web assets.
var binaryBuild struct {
	sync.Once
	path, dir string
	err       error
}

func TestMain(m *testing.M) {
	code := m.Run()
	if binaryBuild.dir != "" {
		if err := os.RemoveAll(binaryBuild.dir); err != nil {
			fmt.Fprintln(os.Stderr, "remove test executable:", err)
			code = 1
		}
	}
	os.Exit(code)
}

func repository(t *testing.T) string {
	t.Helper()
	root, err := filepath.Abs("..")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(root, "go.mod")); err != nil {
		t.Fatalf("run with go test ./test from the repository: %v", err)
	}
	return root
}

func executable(t *testing.T) string {
	t.Helper()
	root := repository(t)
	binaryBuild.Do(func() {
		if supplied := os.Getenv("BSB_TEST_BINARY"); supplied != "" {
			if !filepath.IsAbs(supplied) {
				supplied = filepath.Join(root, supplied)
			}
			binaryBuild.path = supplied
			_, binaryBuild.err = os.Stat(supplied)
			return
		}
		binaryBuild.dir, binaryBuild.err = os.MkdirTemp("", "bsb-go-http-binary-")
		if binaryBuild.err != nil {
			return
		}
		name := "bsb"
		if runtime.GOOS == "windows" {
			name += ".exe"
		}
		binaryBuild.path = filepath.Join(binaryBuild.dir, name)
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
		defer cancel()
		cmd := exec.CommandContext(ctx, "go", "build", "-o", binaryBuild.path, "./cmd/bsb")
		cmd.Dir = root
		if out, err := cmd.CombinedOutput(); err != nil {
			binaryBuild.err = fmt.Errorf("build server: %w\n%s", err, out)
		}
	})
	if binaryBuild.err != nil {
		t.Fatal(binaryBuild.err)
	}
	return binaryBuild.path
}

// Config values are captured in the temporary configuration. Do not let ambient
// production settings override it again inside the child (Load applies env last).
func childEnvironment(extra map[string]string) []string {
	roots := map[string]bool{}
	typ := reflect.TypeOf(server.Config{})
	for i := 0; i < typ.NumField(); i++ {
		roots[strings.ToLower(typ.Field(i).Name)] = true
	}
	env := []string{}
	for _, entry := range os.Environ() {
		key, _, _ := strings.Cut(entry, "=")
		root, _, _ := strings.Cut(key, "_")
		if roots[strings.ToLower(root)] || strings.EqualFold(key, "CONFIG_PATH") {
			continue
		}
		if _, replaced := extra[key]; !replaced {
			env = append(env, entry)
		}
	}
	for k, v := range extra {
		env = append(env, k+"="+v)
	}
	return env
}

func runCLI(t *testing.T, binary, dir string, env map[string]string, success bool, args ...string) string {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, binary, args...)
	cmd.Dir, cmd.Env = dir, childEnvironment(env)
	out, err := cmd.CombinedOutput()
	if ctx.Err() != nil {
		t.Fatalf("CLI timed out: %v\n%s", args, out)
	}
	if success && err != nil || !success && err == nil {
		t.Fatalf("CLI %v success=%v: %v\n%s", args, success, err, out)
	}
	return string(out)
}

func TestCLIConfiguration(t *testing.T) {
	binary, dir := executable(t), t.TempDir()
	t.Run("help", func(t *testing.T) {
		out := runCLI(t, binary, dir, nil, true, "-help")
		for _, flag := range []string{"-config", "-healthcheck"} {
			if !strings.Contains(out, flag) {
				t.Fatalf("help missing %s: %s", flag, out)
			}
		}
	})
	t.Run("removed_mirror_commands", func(t *testing.T) {
		const id = "00000000-0000-4000-8000-000000000000"
		for _, args := range [][]string{{"identity"}, {"invite"}, {"invite", "edge"}, {"revoke", id}, {"issue", id}} {
			out := runCLI(t, binary, dir, nil, false, args...)
			if !strings.Contains(out, "usage: bsb") || strings.Contains(out, args[0]) {
				t.Fatalf("unexpected command handling for %s: %s", args[0], out)
			}
		}
	})
	t.Run("default_json5_only", func(t *testing.T) {
		dir := t.TempDir()
		writeFile(t, filepath.Join(dir, "config.json"), []byte(`{"port":-1}`))
		if out := runCLI(t, binary, dir, map[string]string{"mode": "production"}, false, "-healthcheck"); !strings.Contains(out, "globalSalt") {
			t.Fatalf("missing production setting should fail validation: %s", out)
		}
		if out := runCLI(t, binary, dir, nil, false, "-config", "config.json5", "-healthcheck"); !strings.Contains(out, "config.json5") {
			t.Fatalf("explicit missing path should fail: %s", out)
		}
		writeFile(t, filepath.Join(dir, "config.json5"), []byte(`{broken:`))
		if out := runCLI(t, binary, dir, nil, false, "-healthcheck"); !strings.Contains(out, "parse config") {
			t.Fatalf("invalid default config was ignored: %s", out)
		}
		if out := runCLI(t, binary, dir, nil, false, "-config", "config.json", "-healthcheck"); !strings.Contains(out, "invalid port") {
			t.Fatalf("explicit path was ignored: %s", out)
		}
	})
	t.Run("optional_default_config", func(t *testing.T) {
		dir := t.TempDir()
		probe := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(http.StatusOK)
		}))
		defer probe.Close()
		_, port, _ := net.SplitHostPort(strings.TrimPrefix(probe.URL, "http://"))
		writeFile(t, filepath.Join(dir, "config.json"), []byte(`{broken:`))
		runCLI(t, binary, dir, map[string]string{"port": port}, true, "-healthcheck")
		writeFile(t, filepath.Join(dir, ".env"), []byte("mode=production\nglobalSalt=test-salt\nport="+port+"\n"))
		runCLI(t, binary, dir, nil, true, "-healthcheck")
		writeFile(t, filepath.Join(dir, "config.json5"), []byte(`{port: -1}`))
		runCLI(t, binary, dir, nil, true, "-healthcheck")
		writeFile(t, filepath.Join(dir, ".env"), []byte("port=-1\n"))
		runCLI(t, binary, dir, map[string]string{"port": port}, true, "-healthcheck")
		writeFile(t, filepath.Join(dir, ".env"), []byte("invalid dotenv"))
		if out := runCLI(t, binary, dir, nil, false, "-healthcheck"); !strings.Contains(out, ".env:1") {
			t.Fatalf("invalid dotenv was ignored: %s", out)
		}
	})
	t.Run("invalid_config", func(t *testing.T) {
		for _, data := range []string{"{broken:", "null", "{port: -1}"} {
			file := filepath.Join(dir, "invalid.json5")
			writeFile(t, file, []byte(data))
			runCLI(t, binary, dir, nil, false, "-config", file, "-healthcheck")
		}
		runCLI(t, binary, dir, nil, false, "-config", filepath.Join(dir, "missing.json5"))
	})
	t.Run("healthcheck_ipv6", func(t *testing.T) {
		ln, err := net.Listen("tcp6", "[::1]:0")
		if err != nil {
			t.Skipf("IPv6 loopback unavailable: %v", err)
		}
		probe := &httptest.Server{Listener: ln, Config: &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path != "/api/ready" {
				t.Errorf("unexpected health probe %s", r.URL.Path)
			}
			w.WriteHeader(http.StatusOK)
		})}}
		probe.Start()
		defer probe.Close()
		for _, host := range []string{"::1", "::"} {
			runCLI(t, binary, dir, map[string]string{"listenHost": host, "port": strconv.Itoa(ln.Addr().(*net.TCPAddr).Port)}, true, "-healthcheck")
		}
	})
	t.Run("healthcheck_exit_status", func(t *testing.T) {
		for _, status := range []int{http.StatusOK, http.StatusServiceUnavailable} {
			probe := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Method != "GET" || r.URL.Path != "/api/ready" {
					t.Errorf("unexpected health probe %s %s", r.Method, r.URL.Path)
				}
				w.WriteHeader(status)
			}))
			t.Cleanup(probe.Close)
			_, port, _ := net.SplitHostPort(strings.TrimPrefix(probe.URL, "http://"))
			file := filepath.Join(dir, "health.json5")
			writeFile(t, file, []byte("// JSON5 CLI fixture\n{port: "+port+",}"))
			runCLI(t, binary, dir, nil, status == http.StatusOK, "-config", file, "-healthcheck")
			probe.Close()
		}
		// Keep the socket reserved, without an HTTP server, to avoid accidentally
		// checking another application's readiness on a recently released port.
		ln, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		defer ln.Close()
		port := ln.Addr().(*net.TCPAddr).Port
		runCLI(t, binary, dir, map[string]string{"port": strconv.Itoa(port)}, false, "-config", filepath.Join(dir, "health.json5"), "-healthcheck")
	})
}

type object = map[string]any

type fixture struct {
	binary, dir, configPath string
	config                  object
	db                      *sql.DB
}

func newFixture(t *testing.T) *fixture {
	t.Helper()
	if os.Getenv("BSB_GO_TEST") != "1" {
		t.Skip("set BSB_GO_TEST=1 with isolated loopback PostgreSQL, empty Redis DB 11 (or BSB_TEST_REDIS_DB), and built web/dist")
	}
	root := repository(t)
	if _, err := os.Stat(filepath.Join(root, "web", "dist", "index.html")); err != nil {
		t.Fatalf("BSB_GO_TEST=1 requires prebuilt web/dist/index.html for real frontend hosting checks: %v", err)
	}
	c, err := server.Load(filepath.Join(root, "config", "ci.json5"))
	if err != nil {
		t.Fatalf("load integration configuration: %v", err)
	}
	if !net.ParseIP(c.Postgres.Host).IsLoopback() || !strings.HasPrefix(c.Postgres.DB, "bsb_test_") || !net.ParseIP(c.Redis.Socket.Host).IsLoopback() {
		t.Fatal("BSB_GO_TEST=1 requires loopback IPs for PostgreSQL and Redis and postgres_db beginning bsb_test_")
	}
	f := &fixture{binary: executable(t), dir: t.TempDir()}
	if err := os.CopyFS(filepath.Join(f.dir, "web", "dist"), os.DirFS(filepath.Join(root, "web", "dist"))); err != nil {
		t.Fatalf("copy frontend build into isolated process directory: %v", err)
	}
	// Real sensitive files beside web/dist ensure traversal tests can detect a leak.
	writeFile(t, filepath.Join(f.dir, "config.json"), []byte(`{"secret":"http-test-private-marker"}`))
	writeFile(t, filepath.Join(f.dir, ".env"), []byte("SECRET=http-test-private-marker"))
	name := "bsb_test_http_" + strconv.Itoa(os.Getpid()) + "_" + randomToken(t)
	pg := c.Postgres
	pg.SSLMode = "disable"
	admin, err := sql.Open("postgres", postgresDSN(pg, "postgres"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { admin.Close() })
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := admin.PingContext(ctx); err != nil {
		t.Fatalf("BSB_GO_TEST=1 PostgreSQL unavailable at %s:%d: %v", pg.Host, pg.Port, err)
	}
	if _, err := admin.ExecContext(ctx, "CREATE DATABASE "+pq.QuoteIdentifier(name)); err != nil {
		t.Fatalf("test PostgreSQL user needs CREATEDB permission: %v", err)
	}
	t.Cleanup(func() {
		// Database removal can wait for a PostgreSQL checkpoint on Windows.
		ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
		defer cancel()
		if _, err := admin.ExecContext(ctx, "DROP DATABASE "+pq.QuoteIdentifier(name)+" WITH (FORCE)"); err != nil {
			t.Errorf("remove isolated database %s: %v", name, err)
		}
	})
	f.db, err = sql.Open("postgres", postgresDSN(pg, name))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { f.db.Close() })
	redisDB := 11
	if raw := os.Getenv("BSB_TEST_REDIS_DB"); raw != "" {
		redisDB, err = strconv.Atoi(raw)
		if err != nil || redisDB < 1 {
			t.Fatal("BSB_TEST_REDIS_DB must be a positive, empty Redis database reserved for this suite")
		}
	}
	rc := redis.NewClient(&redis.Options{
		Addr:     net.JoinHostPort(c.Redis.Socket.Host, strconv.Itoa(c.Redis.Socket.Port)),
		Username: c.Redis.Username, Password: c.Redis.Password, DB: redisDB,
		DialTimeout: 3 * time.Second, ReadTimeout: 3 * time.Second, WriteTimeout: 3 * time.Second, MaxRetries: -1,
	})
	t.Cleanup(func() { rc.Close() })
	reserveRedis(t, rc)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.Method != "GET" || r.URL.Query().Get("bvid") == "" || (r.URL.Path != "/x/web-interface/view" && r.URL.Path != "/x/player/pagelist") {
			t.Errorf("unexpected upstream request: %s %s", r.Method, r.URL.RequestURI())
			http.NotFound(w, r)
			return
		}
		if r.URL.Query().Get("bvid") == "knownWrongID" {
			fmt.Fprint(w, `{"code":-404}`)
			return
		}
		pages := []object{{"cid": 1, "page": 1, "part": "P1", "duration": 120}}
		var data any = object{"owner": object{"mid": 42, "name": "Fixture author"}, "title": "Fixture video", "pubdate": 123, "pages": pages}
		if r.URL.Path == "/x/player/pagelist" {
			data = pages
		}
		if err := json.NewEncoder(w).Encode(object{"code": 0, "data": data}); err != nil {
			t.Errorf("mock upstream response: %v", err)
		}
	}))
	t.Cleanup(upstream.Close)
	f.config = object{
		"mode": "test", "port": 0, "globalSalt": "http-test-private-marker", "adminUserID": publicID("testUserId"),
		"schemaFolder": filepath.Join(root, "databases"), "createDatabaseIfNotExist": true, "minUserIDLength": 0,
		"postgres":           object{"enabled": true, "host": pg.Host, "port": pg.Port, "user": pg.User, "password": pg.Password, "db": name, "sslmode": "disable", "max": 5},
		"postgresPrivateMax": 3, "postgresReadOnly": object{"enabled": false},
		"redis":     object{"enabled": true, "socket": object{"host": c.Redis.Socket.Host, "port": c.Redis.Socket.Port}, "username": c.Redis.Username, "password": c.Redis.Password, "database": redisDB, "clientCacheSize": 0},
		"redisRead": object{"enabled": false}, "redisRateLimit": false,
		"bilibiliApiURL": upstream.URL, "bilibiliFallbackApiURL": "",
		"hoursAfterWarningExpires": 24, "maxNumberOfActiveWarnings": 1,
		"mirror":         object{"enabled": false, "stateDirectory": filepath.Join(f.dir, "mirror"), "backupDirectory": filepath.Join(f.dir, "backups")},
		"statistics":     object{"rollupEnabled": false},
		"cidReplacement": object{"enabled": false, "cacheDirectory": filepath.Join(f.dir, "cid-cache")},
		"ota":            object{"enabled": false}, "crons": object{"enabled": false}, "dumpDatabase": object{"enabled": false},
	}
	f.configPath = filepath.Join(f.dir, "config.json5")
	f.saveConfig(t)
	return f
}

func reserveRedis(t *testing.T, rc *redis.Client) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	const lock = "bsb:test:http:exclusive"
	// Atomic reservation refuses nonempty databases and concurrent suite runs.
	script := redis.NewScript(`if redis.call('DBSIZE') ~= 0 then return 0 end; redis.call('SET', KEYS[1], ARGV[1]); return 1`)
	token := randomToken(t)
	ok, err := script.Run(ctx, rc, []string{lock}, token).Int()
	if err != nil {
		t.Fatalf("BSB_GO_TEST=1 Redis unavailable at %s DB %d: %v", rc.Options().Addr, rc.Options().DB, err)
	}
	if ok != 1 {
		t.Fatalf("Redis DB %d must be empty and reserved for this suite; choose BSB_TEST_REDIS_DB on an isolated instance", rc.Options().DB)
	}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if value, err := rc.Get(ctx, lock).Result(); err != nil || value != token {
			t.Errorf("Redis reservation lost; refusing cleanup: %v", err)
			return
		}
		// Only this suite's previously empty, reserved logical DB is cleaned.
		// Collect before deleting so SCAN is not affected by our mutations.
		var keys []string
		iter := rc.Scan(ctx, 0, "*", 200).Iterator()
		for iter.Next(ctx) {
			if key := iter.Val(); key != lock {
				keys = append(keys, key)
			}
		}
		if err := iter.Err(); err != nil {
			t.Errorf("scan reserved Redis DB: %v", err)
			return
		}
		for len(keys) > 0 {
			n := min(200, len(keys))
			if err := rc.Del(ctx, keys[:n]...).Err(); err != nil {
				t.Errorf("clean reserved Redis DB: %v", err)
				return
			}
			keys = keys[n:]
		}
		if err := rc.Del(ctx, lock).Err(); err != nil {
			t.Errorf("release Redis DB reservation: %v", err)
		}
	})
}

func postgresDSN(d server.Database, name string) string {
	u := url.URL{Scheme: "postgres", Host: net.JoinHostPort(d.Host, strconv.Itoa(d.Port)), Path: "/" + name, User: url.UserPassword(d.User, d.Password)}
	u.RawQuery = "sslmode=disable&connect_timeout=5&application_name=bsb-go-http-test"
	return u.String()
}

func randomToken(t *testing.T) string {
	t.Helper()
	var b [8]byte
	if _, err := rand.Read(b[:]); err != nil {
		t.Fatal(err)
	}
	return hex.EncodeToString(b[:])
}

func publicID(raw string) string {
	for range 5000 {
		raw = videoHash(raw)
	}
	return raw
}

func videoHash(raw string) string {
	h := sha256.Sum256([]byte(raw))
	return hex.EncodeToString(h[:])
}

func writeFile(t *testing.T, path string, data []byte) {
	t.Helper()
	if err := os.WriteFile(path, data, 0600); err != nil {
		t.Fatal(err)
	}
}

func (f *fixture) saveConfig(t *testing.T) {
	t.Helper()
	data, err := json.MarshalIndent(f.config, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	writeFile(t, f.configPath, append([]byte("// Isolated Go process fixture.\n"), data...))
}

type processLog struct {
	sync.Mutex
	data bytes.Buffer
}

func (l *processLog) Write(b []byte) (int, error) {
	l.Lock()
	defer l.Unlock()
	return l.data.Write(b)
}

func (l *processLog) String() string {
	l.Lock()
	defer l.Unlock()
	return l.data.String()
}

type process struct {
	cmd    *exec.Cmd
	log    processLog
	done   chan struct{}
	err    error
	origin string
	port   string
	client *http.Client
}

var listening = regexp.MustCompile(`BSB Go listening on .*:([0-9]+)`)

func (f *fixture) start(t *testing.T) *process {
	t.Helper()
	p := &process{done: make(chan struct{}), client: &http.Client{Timeout: 10 * time.Second, Transport: &http.Transport{Proxy: nil}, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}}
	p.cmd = exec.Command(f.binary, "-config", f.configPath)
	p.cmd.Dir, p.cmd.Env = f.dir, childEnvironment(nil)
	p.cmd.Stdout, p.cmd.Stderr = &p.log, &p.log
	configureProcess(p.cmd)
	if err := p.cmd.Start(); err != nil {
		t.Fatal(err)
	}
	go func() { p.err = p.cmd.Wait(); close(p.done) }()
	t.Cleanup(func() { p.stop(t); p.client.CloseIdleConnections() })
	timer := time.NewTimer(30 * time.Second)
	defer timer.Stop()
	tick := time.NewTicker(20 * time.Millisecond)
	defer tick.Stop()
	for {
		select {
		case <-p.done:
			t.Fatalf("server exited before listening: %v\n%s", p.err, p.log.String())
		case <-timer.C:
			t.Fatalf("server startup timed out\n%s", p.log.String())
		case <-tick.C:
			if m := listening.FindStringSubmatch(p.log.String()); len(m) == 2 {
				p.port, p.origin = m[1], "http://127.0.0.1:"+m[1]
				p.request(t, "GET", "/api/ready", nil, 200)
				return p
			}
		}
	}
}

func (p *process) stop(t *testing.T) {
	t.Helper()
	select {
	case <-p.done:
		if p.err != nil {
			t.Errorf("server exit: %v\n%s", p.err, p.log.String())
		}
		return
	default:
	}
	if err := interruptProcess(p.cmd); err != nil {
		t.Errorf("signal server shutdown: %v", err)
		p.cmd.Process.Kill()
	}
	select {
	case <-p.done:
		if p.err != nil {
			t.Errorf("server did not exit cleanly: %v\n%s", p.err, p.log.String())
		}
	case <-time.After(20 * time.Second):
		p.cmd.Process.Kill()
		<-p.done
		t.Errorf("server shutdown timed out\n%s", p.log.String())
	}
}

type response struct {
	header http.Header
	body   []byte
}

func (p *process) request(t *testing.T, method, path string, body any, status int, headers ...http.Header) response {
	t.Helper()
	var reader io.Reader
	if body != nil {
		data, err := json.Marshal(body)
		if err != nil {
			t.Fatal(err)
		}
		reader = bytes.NewReader(data)
	}
	req, err := http.NewRequest(method, p.origin+path, reader)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("User-Agent", "BSB-Go-HTTP-Tests")
	req.Header.Set("Cache-Control", "no-transform")
	req.Header.Set("Accept-Encoding", "identity")
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	for _, h := range headers {
		for k, values := range h {
			req.Header[k] = values
		}
	}
	res, err := p.client.Do(req)
	if err != nil {
		t.Fatalf("%s %s: %v\n%s", method, path, err, p.log.String())
	}
	defer res.Body.Close()
	data, err := io.ReadAll(io.LimitReader(res.Body, 16<<20))
	if err != nil {
		t.Fatal(err)
	}
	if res.StatusCode != status {
		t.Fatalf("%s %s: HTTP %d, want %d: %.1000s\nServer log:\n%s", method, path, res.StatusCode, status, data, p.log.String())
	}
	return response{header: res.Header, body: data}
}

func decode[T any](t *testing.T, r response) T {
	t.Helper()
	var data T
	if err := json.Unmarshal(r.body, &data); err != nil {
		t.Fatalf("invalid JSON: %v: %.500s", err, r.body)
	}
	return data
}

func query(path string, values ...string) string {
	q := url.Values{}
	for i := 0; i < len(values); i += 2 {
		q.Add(values[i], values[i+1])
	}
	return path + "?" + q.Encode()
}

func (f *fixture) scalar(t *testing.T, stmt string, args ...any) int {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	var value int
	if err := f.db.QueryRowContext(ctx, stmt, args...).Scan(&value); err != nil {
		t.Fatal(err)
	}
	return value
}
