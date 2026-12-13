import { parentPort } from "worker_threads";
import { createHash } from "crypto";
import { verifyCidSegments } from "../service/cid/segmentVerification";

export type Job = { hash: string; rounds: number } | { comparison: Parameters<typeof verifyCidSegments> };
parentPort?.on("message", (job: Job) => {
    if ("comparison" in job) return parentPort.postMessage(verifyCidSegments(...job.comparison));
    let hash = job.hash;
    for (let i = 0; i < job.rounds; i++) hash = createHash("sha256").update(hash).digest("hex");
    parentPort.postMessage(hash);
});
