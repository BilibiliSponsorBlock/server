import { execFileSync } from "child_process";
import fs from "fs";
import path from "path";

export const getCommit = (): string => {
    // A stale deployment environment must not disguise the code baked into the image.
    try {
        const revision = fs.readFileSync(path.resolve(__dirname, "../../commit.txt"), "utf8").trim();
        if (/^[a-f0-9]{40}$/i.test(revision)) return revision;
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    return process.env.BSB_GIT_COMMIT || execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
};
