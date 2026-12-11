import assert from "assert";
import sinon from "sinon";
import { config } from "../../src/config";
import { Logger } from "../../src/utils/logger";

describe("production logger", () => {
    it("does not build debug messages when debug logging is disabled", () => {
        const sandbox = sinon.createSandbox();
        const render = sandbox.spy(() => { throw new Error("must not serialize debug data"); });
        const settings = Logger as unknown as { _settings: Record<string, boolean> };
        sandbox.stub(settings, "_settings").value({ ERROR: true, WARN: true, INFO: false, DEBUG: false });
        const output = sandbox.stub(console, "log");
        try {
            assert.doesNotThrow(() => Logger.debug(render));
            sinon.assert.notCalled(render);
            sinon.assert.notCalled(output);
        } finally {
            sandbox.restore();
        }
    });

    it("evaluates an enabled lazy debug message exactly once", () => {
        const sandbox = sinon.createSandbox();
        const render = sandbox.spy(() => "lazy debug message");
        const settings = Logger as unknown as { _settings: Record<string, boolean> };
        sandbox.stub(settings, "_settings").value({ ERROR: true, WARN: true, INFO: true, DEBUG: true });
        const output = sandbox.stub(console, "log");
        try {
            Logger.debug(render);
            sinon.assert.calledOnce(render);
            sinon.assert.calledOnce(output);
            assert.ok(output.firstCall.args.some(value => String(value).includes("lazy debug message")));
        } finally {
            sandbox.restore();
        }
    });

    it("writes a structured error with context and stack", () => {
        const originalMode = config.mode;
        const originalCommit = (global as any).HEADCOMMIT;
        const consoleStub = sinon.stub(console, "log");

        config.mode = "production";
        (global as any).HEADCOMMIT = "logger-test-commit";

        try {
            Logger.error(new Error("logger test failure"), { requestID: "request-123", statusCode: 500 });
            const event = JSON.parse(consoleStub.firstCall.args[0]);

            assert.strictEqual(event.level, "ERROR");
            assert.strictEqual(event.message, "logger test failure");
            assert.strictEqual(event.version, "logger-test-commit");
            assert.strictEqual(event.requestID, "request-123");
            assert.strictEqual(event.statusCode, 500);
            assert.match(event.errorStack, /logger test failure/);
        } finally {
            config.mode = originalMode;
            (global as any).HEADCOMMIT = originalCommit;
            consoleStub.restore();
        }
    });
});
