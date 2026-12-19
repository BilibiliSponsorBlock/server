package server

import (
	"encoding/json"
	"math"
	"net/http"
	"net/http/httptest"
	"net/url"
	"reflect"
	"strings"
	"testing"
)

func TestSubmissionRejectsMalformedInput(t *testing.T) {
	valid := func() M {
		return M{"videoID": "BV1xx411c7mD", "cid": "1", "userID": "submission-user", "videoDuration": 120,
			"segments": []any{M{"segment": []any{10, 20}, "category": "sponsor"}}}
	}
	for _, tc := range []struct {
		name, field string
		value       any
		message     string
	}{
		{"segments object", "segments", M{}, "No valid segments."},
		{"segments null", "segments", nil, "No valid segments."},
		{"segments empty", "segments", []any{}, "No valid segments."},
		{"null segment", "segments", []any{nil}, "No valid segments."},
		{"missing pair", "segments", []any{M{"category": "sponsor"}}, "No valid segments."},
		{"short pair", "segments", []any{M{"segment": []any{1}, "category": "sponsor"}}, "No valid segments."},
		{"long pair", "segments", []any{M{"segment": []any{1, 2, 3}, "category": "sponsor"}}, "No valid segments."},
		{"missing category", "segments", []any{M{"segment": []any{1, 2}}}, "No valid segments."},
		{"boolean time", "segments", []any{M{"segment": []any{true, 2}, "category": "sponsor"}}, "No valid segments."},
		{"description", "segments", []any{M{"segment": []any{1, 2}, "category": "sponsor", "description": "unexpected"}}, "No valid segment description."},
		{"missing user", "userID", "", "No userID provided"},
		{"short user", "userID", "a", "No valid userID."},
		{"missing video", "videoID", "", "No valid videoID."},
		{"invalid video", "videoID", "not-a-bvid", "No valid videoID."},
		{"zero cid", "cid", "0", "No valid cid."},
		{"leading zero cid", "cid", "01", "No valid cid."},
		{"fractional cid", "cid", "1.5", "No valid cid."},
		{"exponential cid", "cid", "1e2", "No valid cid."},
		{"negative duration", "videoDuration", -1, "No valid videoDuration."},
		{"null duration", "videoDuration", nil, "No valid videoDuration."},
		{"text duration", "videoDuration", "120 seconds", "No valid videoDuration."},
		{"unknown field", "unexpected", true, "Unknown parameter."},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s := &Server{C: Defaults()}
			s.C.Mode = "production"
			s.C.MinUserIDLength = 5
			body := valid()
			body[tc.field] = tc.value
			// No database or upstream client: malformed input must fail before either is used.
			q := request{Server: s, body: body, query: url.Values{}}
			got := q.submit()
			if got.code != 400 || !strings.Contains(text(got.body), tc.message) {
				t.Fatalf("submission = %#v, want 400 containing %q", got, tc.message)
			}
		})
	}
	t.Run("normalized duplicate times", func(t *testing.T) {
		body := valid()
		body["segments"] = []any{
			M{"segment": []any{10, 20}, "category": "sponsor"},
			M{"segment": []any{"10.0", json.Number("20")}, "category": "sponsor", "actionType": "skip"},
		}
		q := request{Server: &Server{C: Defaults()}, body: body}
		if got := q.submit(); got.code != 400 || got.body != "No valid duplicate segments." {
			t.Fatalf("duplicate submission = %#v", got)
		}
	})
	for _, field := range []string{"videoID", "cid", "userID", "videoDuration", "userAgent"} {
		t.Run("conflicting "+field, func(t *testing.T) {
			body := valid()
			body["userAgent"] = "body-agent"
			q := request{Server: &Server{C: Defaults()}, body: body, query: url.Values{field: {"conflicting-value"}}}
			if got := q.submit(); got.code != 400 || got.body != "Conflicting "+field+" values in query and body." {
				t.Fatalf("conflicting submission = %#v", got)
			}
		})
	}
}

func TestDecimalInputBoundaries(t *testing.T) {
	for _, v := range []any{0, -1, 1.5, "0", "-0.5", ".5", json.Number("12.25")} {
		if !decimal(v) {
			t.Errorf("rejected finite decimal %#v", v)
		}
	}
	for _, v := range []any{nil, true, "", " 1", "1 ", "+1", "1e2", "0x10", "Infinity", "NaN", math.Inf(1), math.NaN(), []any{1}, strings.Repeat("9", 400)} {
		if decimal(v) {
			t.Errorf("accepted invalid decimal %#v", v)
		}
	}
}

func TestSegmentFilterContract(t *testing.T) {
	for _, tc := range []struct {
		name          string
		query         url.Values
		search        bool
		cats, acts    []string
		errorContains string
	}{
		{"default read", nil, false, nil, []string{"skip", "mute", "full", "poi"}, ""},
		{"default search", nil, true, nil, []string{"skip"}, ""},
		{"repeated categories", url.Values{"category": {"sponsor", "intro"}, "actionType": {"skip"}}, false, []string{"sponsor", "intro"}, []string{"skip"}, ""},
		{"JSON filters", url.Values{"categories": {`["sponsor"]`}, "actionTypes": {`["skip","mute"]`}}, false, []string{"sponsor"}, []string{"skip", "mute"}, ""},
		{"empty search filters", url.Values{"categories": {`[]`}, "actionTypes": {`[]`}}, true, []string{}, []string{}, ""},
		{"empty read categories", url.Values{"categories": {`[]`}}, false, nil, nil, "No valid categories"},
		{"empty read actions", url.Values{"actionTypes": {`[]`}}, false, nil, nil, "No valid actionTypes"},
		{"mixed category types", url.Values{"categories": {`["sponsor",1]`}}, false, nil, nil, "format requirements"},
		{"mixed action types", url.Values{"actionTypes": {`["skip",1]`}}, false, nil, nil, "format requirements"},
		{"null categories", url.Values{"categories": {`null`}}, false, nil, nil, "format requirements"},
		{"object categories", url.Values{"categories": {`{}`}}, false, nil, nil, "format requirements"},
		{"invalid category characters", url.Values{"category": {"sponsor;drop"}}, false, nil, nil, "format requirements"},
		{"unknown category", url.Values{"categories": {`["sponsor","unknown"]`}}, false, nil, nil, "Unknown category"},
		{"unknown action", url.Values{"actionTypes": {`["skip","unknown"]`}}, false, nil, nil, "Unknown actionType"},
		{"conflicting categories", url.Values{"category": {"sponsor"}, "categories": {`["sponsor"]`}}, false, nil, nil, "Conflicting category"},
		{"conflicting actions", url.Values{"actionType": {"skip"}, "actionTypes": {`["skip"]`}}, false, nil, nil, "Conflicting actionType"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			q := request{Server: &Server{C: Defaults()}, query: tc.query}
			cats, acts, errs := q.filters(tc.search)
			if tc.errorContains != "" {
				if !strings.Contains(strings.Join(errs, "; "), tc.errorContains) {
					t.Fatalf("filter errors = %v, want %q", errs, tc.errorContains)
				}
				return
			}
			if len(errs) != 0 || !reflect.DeepEqual(cats, tc.cats) || !reflect.DeepEqual(acts, tc.acts) {
				t.Fatalf("filters = %v, %v, %v; want %v, %v", cats, acts, errs, tc.cats, tc.acts)
			}
		})
	}
}

func TestSubmissionCoverage(t *testing.T) {
	for _, tc := range []struct {
		name   string
		ranges [][2]float64
		want   float64
	}{
		{"empty", nil, 0},
		{"disjoint", [][2]float64{{8, 10}, {1, 3}}, 4},
		{"overlapping", [][2]float64{{8, 10}, {1, 5}, {3, 9}}, 9},
		{"nested", [][2]float64{{2, 4}, {1, 10}, {2, 5}}, 9},
		{"adjacent", [][2]float64{{5, 8}, {1, 5}}, 7},
		{"duplicate", [][2]float64{{1, 4}, {1, 4}}, 3},
		{"point of interest", [][2]float64{{5, 5}}, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := coverage(tc.ranges); got != tc.want {
				t.Fatalf("covered duration = %g, want %g", got, tc.want)
			}
		})
	}
}

func TestSubmissionUserAgent(t *testing.T) {
	for _, tc := range []struct {
		name, origin, version string
		body                  M
		want                  string
	}{
		{"missing", "", "", nil, ""},
		{"origin", "chrome-extension://extension-id", "", nil, "extension-id"},
		{"version", "moz-extension://extension-id", "1.2.3", nil, "extension-id/1.2.3"},
		{"explicit", "https://example.test", "1.2.3", M{"userAgent": "client/2"}, "client/2"},
		{"explicit empty", "https://example.test", "1.2.3", M{"userAgent": ""}, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := httptest.NewRequest("POST", "/api/skipSegments", nil)
			r.Header.Set("Origin", tc.origin)
			r.Header.Set("X-Ext-Version", tc.version)
			q := request{r: r, body: tc.body}
			if got := q.agent(); got != tc.want {
				t.Fatalf("user agent = %q, want %q", got, tc.want)
			}
		})
	}
}

func TestSubmissionRefreshesChangedVideo(t *testing.T) {
	s := fixture(t)
	q := request{Server: s, ctx: s.ctx, d: s.db}
	calls := 0
	cid := "1"
	duration := 120
	s.client.Transport = roundTrip(func(r *http.Request) (*http.Response, error) {
		calls++
		return jsonReply(M{"data": M{"owner": M{"mid": 321}, "pages": []M{{"cid": cid, "duration": duration}}}}), nil
	})
	check := func(want int) {
		t.Helper()
		v, err := q.submissionDetails("video", cid, float64(duration))
		if err != nil || v.duration(cid) != float64(duration) || calls != want {
			t.Fatal(v, err, calls)
		}
	}
	check(1)
	check(1)
	duration = 90
	check(2)
	cid = "2"
	check(3)
	fetch(t, s, "POST", "/api/skipSegments", M{"videoID": "video", "userID": "user", "cid": cid, "videoDuration": 91.5, "segments": []M{{"category": "sponsor", "segment": []int{0, 73}}}}, 403)
}

func TestVideoFallbackIsTransient(t *testing.T) {
	s := fixture(t)
	q := request{Server: s, ctx: s.ctx, d: s.db}
	calls := 0
	s.C.BilibiliFallbackAPIURL = ""
	s.client.Transport = roundTrip(func(r *http.Request) (*http.Response, error) {
		calls++
		pages := []M{{"cid": 1, "duration": 90}}
		if r.URL.Path == "/x/player/pagelist" {
			return jsonReply(M{"data": pages}), nil
		}
		if calls == 1 {
			return jsonReply(M{"code": 1}), nil
		}
		return jsonReply(M{"data": M{"owner": M{"mid": 321}, "pages": pages}}), nil
	})
	for _, owner := range []string{"", "321", "321"} {
		v, err := q.details("fallback", false)
		if err != nil || v.AuthorID != owner {
			t.Fatal(v, err)
		}
	}
	if calls != 3 {
		t.Fatal(calls)
	}
}
