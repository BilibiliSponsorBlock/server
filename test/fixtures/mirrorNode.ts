/** Isolated two-database protocol fixture. TLS transport alone is replaced with loopback HTTP. */
import axios from "axios";
import fs from "fs";
import { config } from "../../src/config";
import * as transport from "../../src/service/mirror/transport";
import { signedHeaders } from "../../src/service/mirror/identity";
import { initDb } from "../../src/databases/databases";
import { connectionPromise } from "../../src/service/redis/redis";
import { initializeMirrorService, synchronizeMirror, startMirrorService } from "../../src/service/mirror/runtime";
import { createServer } from "../../src/app";
import { installVideoDetailsMock } from "../mocks/videoDetailsMock";
import { mirrorPool } from "../../src/service/mirror/database";

if (process.env.BSB_MIRROR_FIXTURE !== "1" || !/^bsb_test_mirror_[a-z]+$/.test(config.postgres.db)) {
    throw new Error("Mirror fixture only operates on isolated test databases");
}
const ports = JSON.parse(process.env.BSB_MIRROR_FIXTURE_PORTS ?? "{}");
(transport as { mirrorRequest: typeof transport.mirrorRequest }).mirrorRequest = async (origin, route, method = "GET", body?, download?) => {
    const port = ports[origin];
    if (!port) throw new Error("Unknown fixture origin");
    const response = await axios({ url: `http://127.0.0.1:${port}${route}`, method, data: body, proxy: false,
        headers: { ...await signedHeaders(method, route, body), ...(config.mirror.token ? { Authorization: `Bearer ${config.mirror.token}` } : {}) },
        responseType: download ? "arraybuffer" : "json", validateStatus: () => true, timeout: 30000 });
    if (response.status !== 200) throw new transport.MirrorHTTPError(response.status, response.data);
    if (download) {
        fs.writeFileSync(download.file, response.data, { mode: 0o600 });
        return;
    }
    return response.data;
};
installVideoDetailsMock();
config.userCounterURL = null;
void (async () => {
    await initDb();
    await connectionPromise;
    await initializeMirrorService();
    const server = createServer(() => {
        const address = server.address();
        if (!address || typeof address === "string") throw new Error("Fixture requires a TCP listening port");
        if (config.mode === "production") startMirrorService();
        process.send?.({ ready: true, port: address.port });
    });
    process.on("message", (message: any) => {
        void (async () => {
            if (message.command === "ports") {
                for (const origin of Object.keys(ports)) delete ports[origin];
                Object.assign(ports, message.ports);
            }
            if (message.command === "sync") await synchronizeMirror();
            if (message.command === "viewLimit") config.rateLimit.view.max = message.max;
            if (message.command === "sql") {
                const result = await mirrorPool.query(message.sql, message.params);
                process.send?.({ request: message.request, rows: result.rows });
                return;
            }
            process.send?.({ request: message.request, done: true });
        })().catch(error => process.send?.({ request: message.request, error: String(error) }));
    });
})().catch(error => { process.stderr.write(String(error)); process.exit(1); });
