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

func TestPortRefreshMetadata(t *testing.T) {
	if matchingDurations(99.5, 100, 101, 101.9) || matchingDurations(100, 102) || !matchingDurations(100, 101.9) {
		t.Fatal("duration tolerance")
	}
	s := fixture(t)
	const video = "BV1xx411c7mD"
	const source = "abcdefghijk"
	edited := false
	refresh := false
	s.client.Transport = roundTrip(func(r *http.Request) (*http.Response, error) {
		if r.URL.Hostname() == "127.0.0.1" {
			return http.DefaultTransport.RoundTrip(r)
		}
		d := 120
		if edited && r.URL.Query().Get("videoID") == source {
			d = 90
		}
		a := []M{{"segment": []int{1, 3}, "category": "sponsor", "UUID": "first", "videoDuration": d, "votes": 1, "actionType": "skip"}}
		if refresh {
			a = append(a, M{"segment": []int{6, 8}, "category": "sponsor", "UUID": "extra", "videoDuration": d, "votes": 1, "locked": 1, "actionType": "skip"})
		}
		return jsonReply(a), nil
	})
	params := M{"userID": "owner", "bvID": video, "ytbID": source, "biliDuration": 120}
	key := parsed[M](t, fetch(t, s, "POST", "/api/portVideo", params, 200))["UUID"]
	refresh = true
	fetch(t, s, "POST", "/api/updatePortedSegments", M{"videoID": video, "UUID": key}, 200)
	if num(one(s.ctx, s.db, `SELECT locked FROM public."sponsorTimes" WHERE "portUUID"=$1 AND "ytbSegmentUUID"='extra'`, key)["locked"]) != 1 {
		t.Fatal("lost source lock")
	}
	params["ytbID"] = "another-src"
	fetch(t, s, "POST", "/api/portVideo", params, 409)
	edited = true
	fetch(t, s, "POST", "/api/portVideo", params, 200)
}
