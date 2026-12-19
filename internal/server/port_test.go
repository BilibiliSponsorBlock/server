package server

import (
	"net/http"
	"testing"
)

func TestPortRefreshRechecksBinding(t *testing.T) {
	s := fixture(t)
	const video = "BV1xx411c7mD"
	params := M{"userID": "owner", "bvID": video, "ytbID": "abcdefghijk", "biliDuration": 120}
	var binding string
	s.client.Transport = roundTrip(func(r *http.Request) (*http.Response, error) {
		if r.URL.Hostname() == "127.0.0.1" {
			return http.DefaultTransport.RoundTrip(r)
		}
		if r.URL.Hostname() != "sponsor.ajay.app" {
			t.Fatal("unexpected upstream")
		}
		segments := []M{{"segment": []float64{1, 3}, "category": "sponsor", "UUID": "original", "videoDuration": 120, "votes": 1, "actionType": "skip"}}
		if binding != "" {
			// Complete a vote while refresh is still waiting for its upstream response.
			fetch(t, s, "POST", "/api/votePort", M{"UUID": binding, "bvID": video, "userID": "owner", "type": 0}, 200)
			segments = append(segments, M{"segment": []float64{5, 9}, "category": "sponsor", "UUID": "new", "videoDuration": 120, "votes": 1, "actionType": "skip"})
		}
		return jsonReply(segments), nil
	})
	binding = str(parsed[M](t, fetch(t, s, "POST", "/api/portVideo", params, 200)), "UUID")
	fetch(t, s, "POST", "/api/updatePortedSegments", M{"videoID": video, "UUID": binding}, 404)
	if got := fetch(t, s, "GET", "/api/skipSegments?videoID="+video, nil, 200); got != "[]" {
		t.Fatalf("visible segments after binding deactivation: %s", got)
	}
}
