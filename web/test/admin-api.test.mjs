import assert from "node:assert/strict";
import test from "node:test";
import { api } from "../src/admin/api.ts";

function pending(_url, { signal }) {
  return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
}

test("timeouts cover the response body and leave writes available for manual retry", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const request = t.mock.method(globalThis, "fetch", async (url, init) => ({
    headers: new Headers({ "content-type": "application/json" }), ok: true,
    json: () => pending(url, init),
  }));
  const result = api("backup", {});
  await assert.rejects(api("backup", {}), /重复提交/);
  t.mock.timers.tick(15_000);
  await assert.rejects(result, /超时.*确认操作结果/);
  assert.equal(request.mock.callCount(), 1);
  request.mock.mockImplementation(async () => Response.json({ ok: true }));
  assert.deepEqual(await api("backup", {}), { ok: true });
});

test("authentication has a longer timeout and callers can cancel reads", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const request = t.mock.method(globalThis, "fetch", pending);
  const login = api("login", {});
  const controller = new AbortController();
  const overview = api("overview", undefined, controller.signal);
  controller.abort();
  await assert.rejects(overview, { name: "AbortError" });
  t.mock.timers.tick(15_000);
  assert.equal(request.mock.calls[0].arguments[1].signal.aborted, false);
  t.mock.timers.tick(15_000);
  await assert.rejects(login, /超时/);
});

test("network failures and server validation errors remain distinguishable", async t => {
  const request = t.mock.method(globalThis, "fetch", async () => { throw new TypeError("fetch failed"); });
  await assert.rejects(api("overview"), /网络连接异常/);
  request.mock.mockImplementation(async () => Response.json({ error: "参数无效" }, { status: 400 }));
  await assert.rejects(api("user", {}), /参数无效/);
});
