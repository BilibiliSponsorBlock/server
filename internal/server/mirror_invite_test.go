package server

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestRemovedMirrorIssueCommand(t *testing.T) {
	c := Defaults()
	c.Mode = "production"
	if err := Manage(c, []string{"issue", uuid(), "edge"}); err == nil || !strings.HasPrefix(err.Error(), "usage:") || strings.Contains(err.Error(), "issue") {
		t.Fatal("the primary must reject the removed issue command")
	}
}

func TestMirrorCannotIssueInvitations(t *testing.T) {
	c := Defaults()
	c.Mode = "mirror"
	for _, args := range [][]string{{"invite"}, {"invite", "edge"}, {"issue", uuid()}, {"revoke", uuid()}} {
		if err := Manage(c, args); err == nil || !strings.HasPrefix(err.Error(), "usage:") {
			t.Fatalf("mirror should reject %s before connecting to a database", args[0])
		}
	}
}

func TestMirrorInviteBinding(t *testing.T) {
	primary := fixture(t)
	primary.C.Mode = "production"
	primary.C.Mirror.Enabled = true
	primary.C.Mirror.RequireAuth = true
	if err := primary.mirror.init(); err != nil {
		t.Fatal(err)
	}
	api := httptest.NewTLSServer(primary)
	defer api.Close()
	ctx := primary.ctx
	invite := func() string {
		t.Helper()
		token, err := createMirrorInvitation(primary.db, "edge")
		if err != nil {
			t.Fatal(err)
		}
		return token
	}
	revoke := func(id string) {
		t.Helper()
		if err := Manage(primary.C, []string{"revoke", id}); err != nil {
			t.Fatal(err)
		}
	}
	token := invite()
	inviteID, _, ok := strings.Cut(token, ".")
	if !ok || !uuidPattern.MatchString(inviteID) {
		t.Fatal("missing invitation ID")
	}
	pending := one(ctx, primary.db, `SELECT token,enabled,public_key FROM private.mirror WHERE id=$1`, inviteID)
	if pending["token"] != sha(token) || pending["enabled"] != false || pending["public_key"] != nil {
		t.Fatal("invalid pending invitation")
	}

	// Hold both HTTPS challenges until both nodes have passed the initial token check.
	arrived, release := make(chan struct{}, 2), make(chan struct{})
	var edges []*mirrorService
	var identityMu sync.RWMutex // test restarts replace identities behind live TLS handlers
	for range 2 {
		c := Defaults()
		c.Mode = "mirror"
		c.Mirror.StateDirectory = t.TempDir()
		c.Mirror.Token, c.Mirror.PrimaryURL = token, api.URL
		node, err := loadNode(c.Mirror.StateDirectory)
		if err != nil {
			t.Fatal(err)
		}
		s := &Server{C: c, ctx: ctx, db: primary.db}
		s.mirror = &mirrorService{s: s, node: node, client: api.Client()}
		edge := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			select {
			case <-release:
			default:
				arrived <- struct{}{}
				select {
				case <-release:
				case <-r.Context().Done():
					return
				}
			}
			identityMu.RLock()
			defer identityMu.RUnlock()
			s.ServeHTTP(w, r)
		}))
		defer edge.Close()
		s.C.Mirror.PublicURL = edge.URL
		primary.mirror.client = edge.Client()
		edges = append(edges, s.mirror)
	}
	// A failed callback cannot consume the invitation.
	url := edges[0].s.C.Mirror.PublicURL
	edges[0].s.C.Mirror.PublicURL = "http://invalid.example.org"
	if _, err := edges[0].report(ctx); err != upstreamError(503) {
		t.Fatalf("invalid callback: %v", err)
	}
	edges[0].s.C.Mirror.PublicURL = url
	var wg sync.WaitGroup
	var results [2]error
	for i, edge := range edges {
		wg.Go(func() { _, results[i] = edge.report(ctx) })
	}
	for range 2 {
		select {
		case <-arrived:
		case <-time.After(5 * time.Second):
			close(release)
			wg.Wait()
			t.Fatalf("both nodes must reach the callback: %v", results)
		}
	}
	close(release)
	wg.Wait()
	winner, loser := edges[0], edges[1]
	if results[0] == upstreamError(401) && results[1] == nil {
		winner, loser = loser, winner
	} else if results[0] != nil || results[1] != upstreamError(401) {
		t.Fatalf("expected one successful claim: %v", results)
	}
	bound := one(ctx, primary.db, `SELECT id::text,public_key,enabled,status FROM private.mirror WHERE token=$1`, sha(token))
	if bound["id"] != winner.node.ID || bound["public_key"] != winner.node.Public || bound["enabled"] != true || bound["status"].(M)["invited"] != nil {
		t.Fatal("token not bound to the winning node")
	}
	check := func(edge *mirrorService, secret string, want error) {
		t.Helper()
		identityMu.Lock()
		edge.s.C.Mirror.Token = secret
		identityMu.Unlock()
		if _, err := edge.report(ctx); err != want {
			t.Fatalf("report: got %v, want %v", err, want)
		}
	}
	// Restarting with the same identity is idempotent. Another UUID cannot claim it.
	reloaded, err := loadNode(winner.s.C.Mirror.StateDirectory)
	if err != nil {
		t.Fatal(err)
	}
	identityMu.Lock()
	winner.node = reloaded
	identityMu.Unlock()
	check(winner, token, nil)
	check(loser, token, upstreamError(401))
	check(loser, "", upstreamError(401))
	check(loser, "invalid", upstreamError(401))
	unused := invite()
	check(winner, unused, upstreamError(409))
	check(winner, token, nil)
	revoke(strings.SplitN(unused, ".", 2)[0])
	check(loser, unused, upstreamError(401))
	// An old token must fail even when the UUID, public key and stored digest match.
	legacy := strings.Repeat("a", 43)
	exec(ctx, primary.db, `INSERT INTO private.mirror(id,name,token,public_key,verified_at) VALUES($1,'legacy',$2,$3,now())`, loser.node.ID, sha(legacy), loser.node.Public)
	check(loser, legacy, upstreamError(401))
	if err := loser.primary(ctx, "snapshot", nil, &M{}); err != upstreamError(401) {
		t.Fatalf("legacy snapshot authentication: %v", err)
	}
	newInvite := invite()
	check(loser, newInvite, upstreamError(409))
	revoke(loser.node.ID)
	check(loser, newInvite, nil)
	check(winner, newInvite, upstreamError(401))
	revoke(winner.node.ID)
	check(winner, token, upstreamError(401))
	rotated := invite()
	check(winner, rotated, nil)
	check(winner, token, upstreamError(401))
	revoke(winner.node.ID)
	check(winner, rotated, upstreamError(401))
	check(loser, rotated, upstreamError(401))
	// Replacing a lost key at the same URL requires a different invitation.
	replacement, err := loadNode(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	identityMu.Lock()
	winner.node = replacement
	identityMu.Unlock()
	check(winner, token, upstreamError(401))
	check(winner, rotated, upstreamError(401))
	check(winner, invite(), nil)
}
