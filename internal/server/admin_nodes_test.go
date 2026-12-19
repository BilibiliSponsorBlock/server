package server

import (
	"encoding/json"
	"net/url"
	"strings"
	"testing"
)

func TestAdminNodeValidation(t *testing.T) {
	id := uuid()
	for i, body := range []M{
		nil, {"action": true}, {"action": "issue", "id": id}, {"action": "rotate", "id": id},
		{"action": "invite", "id": id}, {"action": "invite", "name": nil},
		{"action": "invite", "name": json.Number("1")}, {"action": "invite", "name": "bad\nname"},
		{"action": "invite", "name": strings.Repeat("镜", 34)}, {"action": "invite", "enabled": true},
		{"action": "revoke"}, {"action": "revoke", "id": "not-a-uuid"},
		{"action": "revoke", "id": id, "name": "unexpected"},
	} {
		if r := (&request{body: body}).adminNode(); r.code != 400 {
			t.Errorf("invalid node action %d returned %d", i, r.code)
		}
	}
	if r := (&request{query: url.Values{"action": {"invite"}}, body: M{"action": "revoke", "id": id}}).adminNode(); r.code != 400 {
		t.Error("write accepted query parameters")
	}
	for _, params := range []string{"page=0", "page=10001", "limit=-1", "limit=x", "limit=101", "page=1&page=2", "q=a&q=b", "q=%00", "q=%ff", "q=" + strings.Repeat("x", 201), "token=1"} {
		query, err := url.ParseQuery(params)
		if err != nil {
			t.Fatal(err)
		}
		if r := (&request{query: query}).adminNodes(); r.code != 400 {
			t.Errorf("invalid node filter %q returned %d", params, r.code)
		}
	}
}

func TestAdminNodeLifecycle(t *testing.T) {
	s := fixture(t)
	post := func(body M, code int) M {
		t.Helper()
		r := (&request{Server: s, d: s.db, ctx: s.ctx, body: body}).adminNode()
		if r.code != code {
			t.Fatalf("%s: got %d, want %d", body["action"], r.code, code)
		}
		return r.body.(M)
	}
	list := func(query url.Values, total int) []M {
		t.Helper()
		r := (&request{Server: s, d: s.db, ctx: s.ctx, query: query}).adminNodes()
		data := r.body.(M)
		if r.code != 200 || num(data["total"]) != float64(total) {
			t.Fatalf("list: got HTTP %d, total %v; want 200, %d", r.code, data["total"], total)
		}
		return data["items"].([]M)
	}
	invite := post(M{"action": "invite", "name": "  Edge_%  "}, 200)
	id, token := str(invite, "id"), str(invite, "token")
	if !uuidPattern.MatchString(id) || !strings.HasPrefix(token, id+".") || one(s.ctx, s.db, `SELECT token FROM private.mirror WHERE id=$1`, id)["token"] != sha(token) {
		t.Fatal("invitation did not persist a digest for the returned secret")
	}
	unused := post(M{"action": "invite"}, 200)
	item := list(url.Values{"q": {"eDgE_%"}}, 1)[0]
	if item["name"] != "Edge_%" || item["pending"] != true || item["invited"] != true || item["enabled"] != false || item["online"] != false || item["bound"] != false {
		t.Fatal("incorrect pending invitation")
	}
	if other := list(url.Values{"q": {str(unused, "id")}}, 1)[0]; other["name"] != "Mirror" {
		t.Fatal("missing default invitation name")
	}
	a, b := list(url.Values{"limit": {"1"}}, 2), list(url.Values{"limit": {"1"}, "page": {"2"}}, 2)
	if len(a) != 1 || len(b) != 1 || a[0]["id"] == b[0]["id"] || len(list(url.Values{"page": {"3"}, "limit": {"1"}}, 2)) != 0 {
		t.Fatal("unexpected node pagination")
	}
	post(M{"action": "revoke", "id": unused["id"]}, 200)
	if revoked := list(url.Values{"q": {"Mirror"}}, 1)[0]; revoked["pending"] != false || revoked["invited"] != true || revoked["enabled"] != false {
		t.Fatal("revoked invitation still pending")
	}

	// Simulate a claim between loading the list and submitting a stale action.
	bound := uuid()
	exec(s.ctx, s.db, `UPDATE private.mirror SET id=$2,public_key='private-test-marker',url='https://east.example.org',
		enabled=true,last_seen=now(),verified_at=now(),acknowledged_cursor='9007199254740993',
		status='{"ready":true,"commit":"0123abc","version":"v1.3.0","phase":"serving","extra":"untrusted-test-marker"}' WHERE id=$1`, id, bound)
	post(M{"action": "revoke", "id": id}, 404)
	post(M{"action": "invite", "id": id}, 400)
	item = list(url.Values{"q": {"EAST.EXAMPLE"}}, 1)[0]
	if item["id"] != bound || item["bound"] != true || item["pending"] != false || item["ready"] != true || item["online"] != true || item["phase"] != "serving" || item["commit"] != "0123abc" || item["version"] != "v1.3.0" || item["cursor"] != "9007199254740993" || item["lastSeen"] == nil || item["verifiedAt"] == nil {
		t.Fatal("bound node status is incorrect")
	}
	encoded := string(encode(list(nil, 2)))
	for _, secret := range []string{token, sha(token), "private-test-marker", "untrusted-test-marker", `"token"`, `"public_key"`, `"status"`} {
		if strings.Contains(encoded, secret) {
			t.Fatal("node list exposed a credential or raw status")
		}
	}
	for _, stale := range []string{`verified_at=now()-interval '11 minutes'`, `verified_at=now(),last_seen=now()-interval '16 minutes'`, `last_seen=now(),status='{"ready":false,"commit":{"key":"hidden"},"version":["hidden"],"phase":["hidden"]}'`} {
		exec(s.ctx, s.db, `UPDATE private.mirror SET `+stale+` WHERE id=$1`, bound)
		item = list(url.Values{"q": {bound}}, 1)[0]
		if item["online"] != false || strings.Contains(string(encode(item)), "hidden") {
			t.Fatal("offline criteria or scalar status projection failed")
		}
	}
	post(M{"action": "revoke", "id": bound}, 200)
	if num(one(s.ctx, s.db, `SELECT count(*) AS n FROM private.mirror WHERE NOT enabled AND token IS NULL AND verified_at IS NULL AND url IS NULL`)["n"]) != 2 {
		t.Fatal("revocation did not invalidate credentials and release the URL")
	}
}
