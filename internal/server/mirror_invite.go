package server

import (
	"crypto/rand"
	"database/sql"
	"encoding/base64"
	"errors"
	"strings"

	"github.com/lib/pq"
)

// A pending invitation has a temporary ID for revocation before registration.
func createMirrorInvitation(db *sql.DB, name string) (string, error) {
	if name == "" {
		name = "Mirror"
	}
	var token [32]byte
	if _, err := rand.Read(token[:]); err != nil {
		return "", err
	}
	id := uuid()
	secret := id + "." + base64.RawURLEncoding.EncodeToString(token[:])
	_, err := db.Exec(`INSERT INTO private.mirror(id,name,token,enabled,status)
		VALUES($1,$2,$3,false,'{"invited":true}')`, id, name, sha(secret))
	if err != nil {
		return "", err
	}
	return secret, nil
}

// The token column is unique. PostgreSQL rechecks this predicate under the
// row lock after a competing claim, rotation or revocation commits.
const reportCredential = `token=$1 AND (
	(enabled AND id=$2 AND public_key=$3) OR
	(NOT enabled AND public_key IS NULL AND status->>'invited'='true'))`

func canReport(q *request, id, pub, digest string) bool {
	if !signedMirrorRequest(q, pub) {
		return false
	}
	if digest != "" {
		return q.one(`SELECT 1 FROM private.mirror WHERE `+reportCredential, digest, id, pub) != nil
	}
	if q.C.Mirror.RequireAuth || q.r.Header.Get("Authorization") != "" {
		return false
	}
	r := q.one(`SELECT enabled,public_key FROM private.mirror WHERE id=$1`, id)
	return r == nil || r["enabled"] == true && r["public_key"] == pub
}

// Bind only after the HTTPS challenge succeeds. No lock spans the network call.
func saveMirrorReport(q *request, id, pub, digest, name, origin string, st M) result {
	origin = strings.TrimRight(origin, "/")
	if digest != "" {
		return q.transaction(func() result {
			// A revoked UUID can rejoin with a new invitation. A failed or lost
			// claim rolls back both changes, retaining the revocation.
			q.exec(`DELETE FROM private.mirror WHERE id=$1 AND NOT enabled AND token IS NULL
				AND (public_key IS NULL OR public_key=$2)`, id, pub)
			res, err := q.d.ExecContext(q.ctx, `UPDATE private.mirror SET
				id=$2,public_key=$3,name=$4,url=$5,status=$6,enabled=true,verified_at=now(),last_seen=now()
				WHERE `+reportCredential, digest, id, pub, name, origin, string(encode(st)))
			return mirrorReportResult(q, res, err)
		})
	}
	res, err := q.d.ExecContext(q.ctx, `INSERT INTO private.mirror AS m(id,name,public_key,url,verified_at,last_seen,status)
		VALUES($1,$2,$3,$4,now(),now(),$5) ON CONFLICT(id) DO UPDATE SET
		name=excluded.name,public_key=excluded.public_key,url=excluded.url,verified_at=now(),last_seen=now(),status=excluded.status
		WHERE m.enabled AND m.public_key=excluded.public_key`, id, name, pub, origin, string(encode(st)))
	return mirrorReportResult(q, res, err)
}

func mirrorReportResult(q *request, res sql.Result, err error) result {
	var pgErr *pq.Error
	if errors.As(err, &pgErr) && pgErr.SQLState() == "23505" {
		// Another node already owns this UUID or URL. The invitation stays unused.
		return status(409)
	}
	must(err)
	n, err := res.RowsAffected()
	must(err)
	if n != 1 {
		return status(401)
	}
	return ok(M{"protocol": 3, "epoch": state(q.ctx, q.d, "epoch"), "versions": versions()})
}
