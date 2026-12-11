import assert from "assert";
import sinon from "sinon";
import fs from "fs";
import childProcess from "child_process";
import { getCommit } from "../../src/utils/getCommit";

describe("image revision metadata", () => {
    const sandbox = sinon.createSandbox();
    afterEach(() => sandbox.restore());

    it("prefers the baked image revision over a stale runtime environment", () => {
        const revision = "a".repeat(40);
        sandbox.stub(fs, "readFileSync").returns(`${revision}\n`);
        sandbox.stub(process, "env").value({ ...process.env, BSB_GIT_COMMIT: "b".repeat(40) });
        const git = sandbox.stub(childProcess, "execFileSync");
        assert.strictEqual(getCommit(), revision);
        sinon.assert.notCalled(git);
    });

    it("keeps the environment fallback for source deployments without an image marker", () => {
        sandbox.stub(fs, "readFileSync").throws(Object.assign(new Error("missing"), { code: "ENOENT" }));
        sandbox.stub(process, "env").value({ ...process.env, BSB_GIT_COMMIT: "source-commit" });
        assert.strictEqual(getCommit(), "source-commit");
    });

    it("uses git when an unversioned local image marker and environment are empty", () => {
        sandbox.stub(fs, "readFileSync").returns("unknown\n");
        sandbox.stub(process, "env").value({ ...process.env, BSB_GIT_COMMIT: "" });
        const git = sandbox.stub(childProcess, "execFileSync").returns("c".repeat(40) + "\n");
        assert.strictEqual(getCommit(), "c".repeat(40));
        sinon.assert.calledWith(git, "git", ["rev-parse", "HEAD"]);
    });
});
