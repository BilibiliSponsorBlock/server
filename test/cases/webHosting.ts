import assert from "assert";
import express from "express";
import { mkdtemp, mkdir, rm, writeFile } from "fs/promises";
import { Server } from "http";
import { AddressInfo } from "net";
import os from "os";
import path from "path";
import { createWebHosting } from "../../src/middleware/webHosting";

const html = "<!doctype html><html><body>web-hosting-test</body></html>";

describe("Web hosting", () => {
    let temporaryDirectory: string;
    let server: Server;
    let origin: string;

    async function start(distDirectory: string): Promise<void> {
        const app = express();
        app.get("/api/ready", (_req, res) => { res.json({ ready: true }); });
        app.use(createWebHosting(distDirectory));
        await new Promise<void>((resolve) => {
            server = app.listen(0, "127.0.0.1", resolve);
        });
        origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    }

    async function stop(): Promise<void> {
        if (!server?.listening) return;
        await new Promise<void>((resolve, reject) => {
            server.close((error) => error ? reject(error) : resolve());
        });
    }

    before(async () => {
        temporaryDirectory = await mkdtemp(path.join(os.tmpdir(), "bsb-web-hosting-"));
        const dist = path.join(temporaryDirectory, "dist");
        await mkdir(path.join(dist, "assets"), { recursive: true });
        await mkdir(path.join(dist, "api"));
        await mkdir(path.join(temporaryDirectory, "src"));
        await writeFile(path.join(dist, "index.html"), html);
        await writeFile(path.join(dist, "assets", "app-test.js"), "window.webHostingTest = true;");
        await writeFile(path.join(dist, "api", "leak.json"), '{"private":true}');
        await writeFile(path.join(dist, ".env"), "SECRET=hidden");
        await writeFile(path.join(temporaryDirectory, "config.json"), '{"secret":"hidden"}');
        await writeFile(path.join(temporaryDirectory, "config.json5"), "{ secret: 'hidden', }");
        await writeFile(path.join(temporaryDirectory, "src", "app.ts"), "private source");
        await start(dist);
    });

    after(async () => {
        await stop();
        await rm(temporaryDirectory, { recursive: true, force: true });
    });

    for (const route of ["/", "/rank", "/community", "/rank?sort=views", "/community/"]) {
        it(`serves the HTML shell for ${route}`, async () => {
            const response = await fetch(`${origin}${route}`);
            assert.strictEqual(response.status, 200);
            assert.match(response.headers.get("content-type") ?? "", /text\/html/);
            assert.strictEqual(await response.text(), html);
            assert.match(response.headers.get("cache-control") ?? "", /max-age=0/);
        });
    }

    it("serves built assets and supports HEAD requests", async () => {
        const response = await fetch(`${origin}/assets/app-test.js`);
        assert.strictEqual(response.status, 200);
        assert.match(response.headers.get("content-type") ?? "", /javascript/);
        assert.strictEqual(await response.text(), "window.webHostingTest = true;");
        const head = await fetch(`${origin}/rank`, { method: "HEAD" });
        assert.strictEqual(head.status, 200);
        assert.strictEqual(await head.text(), "");
    });

    for (const route of [
        "/api", "/api/missing", "/api/leak.json", "/API/leak.json",
        "/assets/missing.js", "/assets", "/not-a-page", "/rank/missing",
        "/config.json", "/config.json5", "/src/app.ts", "/package.json", "/.env",
        "/%2e%2e%2fconfig.json", "/%2e%2e%2fconfig.json5",
    ]) {
        it(`keeps ${route} isolated from the SPA and private files`, async () => {
            const response = await fetch(`${origin}${route}`);
            assert.strictEqual(response.status, 404);
            const body = await response.text();
            assert.ok(!body.includes("web-hosting-test"));
            assert.ok(!body.includes("hidden"));
            assert.ok(!body.includes("private source"));
        });
    }

    it("does not use the HTML shell for POST", async () => {
        const response = await fetch(`${origin}/rank`, { method: "POST" });
        assert.strictEqual(response.status, 404);
        assert.ok(!(await response.text()).includes("web-hosting-test"));
    });

    it("starts and serves API requests when the frontend has not been built", async () => {
        await stop();
        await start(path.join(temporaryDirectory, "not-built"));
        const response = await fetch(`${origin}/api/ready`);
        assert.strictEqual(response.status, 200);
        assert.deepStrictEqual(await response.json(), { ready: true });
        for (const route of ["/", "/rank", "/community", "/assets/missing.js"]) {
            const missing = await fetch(`${origin}${route}`);
            assert.strictEqual(missing.status, 404);
            await missing.text();
        }
    });
});
