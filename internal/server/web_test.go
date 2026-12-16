package server

import (
	"net/http/httptest"
	"os"
	"testing"
)

func TestPublicPageRoutes(t *testing.T) {
	t.Chdir(t.TempDir())
	if err := os.MkdirAll("web/dist", 0755); err != nil {
		t.Fatal(err)
	}
	const index = "<!doctype html><title>SPA</title>"
	if err := os.WriteFile("web/dist/index.html", []byte(index), 0644); err != nil {
		t.Fatal(err)
	}

	s := &Server{}
	for _, tc := range []struct {
		method, path string
		status       int
		body         string
	}{
		{"GET", "/install", 200, index},
		{"GET", "/install/", 200, index},
		{"GET", "/install?from=home", 200, index},
		{"HEAD", "/install", 200, ""},
		{"POST", "/install", 404, ""},
		{"GET", "/install/missing", 404, ""},
		{"GET", "/mirrors", 200, index},
		{"GET", "/mirrors/", 200, index},
		{"HEAD", "/mirrors", 200, ""},
		{"POST", "/mirrors", 404, ""},
		{"GET", "/mirrors/missing", 404, ""},
	} {
		w := httptest.NewRecorder()
		s.ServeHTTP(w, httptest.NewRequest(tc.method, tc.path, nil))
		if w.Code != tc.status || (tc.status == 200 && w.Body.String() != tc.body) {
			t.Errorf("%s %s: got %d %q, want status %d", tc.method, tc.path, w.Code, w.Body.String(), tc.status)
		}
	}
}
