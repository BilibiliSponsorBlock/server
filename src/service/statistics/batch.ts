/** Bounded micro-batches. Every caller waits for its own batch to commit. */
export class BatchFull extends Error {}

export class Batch<T, R> {
    private queue: { value: T; resolve: (value: R) => void; reject: (error: unknown) => void }[] = [];
    private timer: NodeJS.Timeout | undefined;
    private active: Promise<void> | undefined;
    private closed = false;
    readonly stats = { pending: 0, batches: 0, failed: 0, rejected: 0, committed: 0, lastDurationMs: 0 };

    constructor(private readonly delay: number, private readonly limit: number, private readonly capacity: number,
        private readonly write: (values: T[]) => Promise<R[]>) {}

    push(value: T): Promise<R> {
        if (this.closed || this.stats.pending >= this.capacity) {
            this.stats.rejected++;
            return Promise.reject(new BatchFull("Batch queue unavailable"));
        }
        this.stats.pending++;
        return new Promise((resolve, reject) => {
            this.queue.push({ value, resolve, reject });
            if (this.active === undefined && this.queue.length >= this.limit) this.flush();
            else if (this.active === undefined && !this.timer) this.timer = setTimeout(() => this.flush(), this.delay);
        });
    }

    private flush(): void {
        clearTimeout(this.timer);
        this.timer = undefined;
        if (this.active !== undefined || !this.queue.length) return;
        const batch = this.queue.splice(0, this.limit);
        const start = Date.now();
        this.active = Promise.resolve().then(() => this.write(batch.map(item => item.value))).then(results => {
            if (results.length !== batch.length) throw new Error("Incomplete batch result");
            this.stats.committed += batch.length;
            batch.forEach((item, i) => item.resolve(results[i]));
        }).catch(error => {
            this.stats.failed += batch.length;
            batch.forEach(item => item.reject(error));
        }).finally(() => {
            this.stats.pending -= batch.length;
            this.stats.lastDurationMs = Date.now() - start;
            this.stats.batches++;
            this.active = undefined;
            if (this.queue.length) this.flush();
        });
    }

    async drain(close = false): Promise<void> {
        if (close) this.closed = true;
        this.flush();
        while (this.active !== undefined) await this.active;
    }
}
