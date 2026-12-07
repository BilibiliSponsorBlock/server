import { randomBytes, createHash } from "crypto";
import { mirrorPool } from "./database";
import { loadIdentity, uuidPattern } from "./identity";

async function main(): Promise<void> {
    const [command, id, ...words] = process.argv.slice(2);
    if (command === "identity") {
        const node = await loadIdentity();
        process.stdout.write(`${JSON.stringify({ id: node.id, publicKey: node.publicKey })}\n`);
        return;
    }
    if (!uuidPattern.test(id ?? "")) throw new Error("Usage: manage.js identity | issue <node-id> <name> | revoke <node-id>");
    if (command === "issue") {
        const token = randomBytes(32).toString("base64url");
        const hash = createHash("sha256").update(token).digest("hex");
        await mirrorPool.query(`INSERT INTO private.mirror (id,name,token) VALUES ($1,$2,$3)
            ON CONFLICT (id) DO UPDATE SET token=excluded.token,enabled=true`, [id, words.join(" ") || "Mirror", hash]);
        // Only this explicit operator command prints a newly generated credential.
        process.stdout.write(`${token}\n`);
    } else if (command === "revoke") {
        await mirrorPool.query("UPDATE private.mirror SET enabled=false,token=NULL,verified_at=NULL WHERE id=$1", [id]);
    } else throw new Error("Unknown mirror management command");
}
if (require.main === module) {
    void main().catch(error => { process.stderr.write(`${(error as Error).message}\n`); process.exitCode = 1; })
        .then(async () => { await mirrorPool.end(); });
}
