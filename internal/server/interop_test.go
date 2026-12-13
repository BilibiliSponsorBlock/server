package server

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"os"
	osexec "os/exec"
	"testing"
	"time"
)

// Use the reference implementation to verify the Go signature and return a
// fresh signature for Go to verify. The temporary identities stay local.
func TestNodeMirrorSignatures(t *testing.T) {
	if os.Getenv("BSB_GO_NODE") != "1" {
		t.Skip("requires Node and the reference test dependencies")
	}
	n, err := loadNode(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	const route = "/api/mirror/upload"
	const ts = "1700000000000"
	body := M{"operations": []M{{"id": uuid(), "text": "镜像👍 <a>&\n"}}, "viewBatch": false}
	message := signature("POST", route, ts, encode(body))
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	cmd := osexec.CommandContext(ctx, "node", "-r", "ts-node/register/transpile-only", "-e", `
        const {verify}=require('node:crypto');
        const assert=require('node:assert/strict');
        const {config}=require('./src/config');
        config.mirror.stateDirectory=process.env.BSB_TEMP_IDENTITY;
        const {nodeID,signatureMessage,signedHeaders,loadIdentity}=require('./src/service/mirror/identity');
        const arg=JSON.parse(require('node:fs').readFileSync(0,'utf8'));
        assert.equal(nodeID(arg.pub),arg.id);
        const message=signatureMessage('POST',arg.route,arg.ts,arg.body);
        assert(verify(null,Buffer.from(message),arg.pub,Buffer.from(arg.sig,'base64')));
        (async()=>{
            const node=await loadIdentity();
            const headers=await signedHeaders('POST',arg.route,arg.body);
            process.stdout.write(JSON.stringify({pub:node.publicKey,headers}));
        })();`)
	cmd.Dir = "../.."
	cmd.Env = append(os.Environ(), "TEST_POSTGRES=1", "BSB_TEMP_IDENTITY="+t.TempDir())
	cmd.Stdin = bytes.NewReader(encode(M{"pub": n.Public, "id": n.ID, "sig": ed25519.Sign(n.key, message), "route": route, "ts": ts, "body": body}))
	var result struct {
		Pub     string
		Headers map[string]string
	}
	out, err := cmd.Output()
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(out, &result); err != nil {
		t.Fatal(err)
	}
	headers := result.Headers
	sig, err := base64.StdEncoding.DecodeString(headers["X-Mirror-Signature"])
	if err != nil || nodeID(result.Pub) != headers["X-Mirror-ID"] || !verify(result.Pub, signature("POST", route, headers["X-Mirror-Time"], encode(body)), sig) {
		t.Fatal("invalid Node signature")
	}
}
