import { Worker } from "worker_threads";
import type { Job } from "./cpuWorker";
import type { verifyCidSegments } from "../service/cid/segmentVerification";

// Separate lanes keep lengthy preview comparisons off the identity hashing path.
function lane<T>(capacity: number) {
    type Task = { job: Job; resolve: (value: T) => void; reject: (error: Error) => void };
    const queue: Task[] = [];
    let worker: Worker;
    let current: Task;
    function next() {
        if (current || !queue.length) return;
        current = queue.shift();
        try {
            if (!worker) {
                const file = require.resolve("./cpuWorker");
                const instance = worker = new Worker(file, { execArgv: file.endsWith(".ts") ? ["-r", "ts-node/register/transpile-only"] : [] });
                instance.on("message", result => {
                    if (instance !== worker) return;
                    current.resolve(result);
                    current = undefined;
                    instance.unref();
                    next();
                });
                const failed = (error: Error) => {
                    if (instance !== worker) return;
                    worker = undefined;
                    current?.reject(error);
                    current = undefined;
                    for (const task of queue.splice(0)) task.reject(error);
                };
                instance.on("error", failed);
                instance.on("exit", () => failed(new Error("CPU worker stopped")));
            }
            worker.ref();
            worker.postMessage(current.job);
        } catch (error) {
            worker?.unref();
            current.reject(error as Error);
            current = undefined;
            setImmediate(next);
        }
    }
    return (job: Job) => new Promise<T>((resolve, reject) => {
        if (queue.length >= capacity) return reject(new Error("CPU queue busy"));
        queue.push({ job, resolve, reject });
        next();
    });
}
export const hashInWorker = lane<string>(512);
const compare = lane<ReturnType<typeof verifyCidSegments>>(4);
export const compareInWorker = (...comparison: Parameters<typeof verifyCidSegments>) => compare({ comparison });
