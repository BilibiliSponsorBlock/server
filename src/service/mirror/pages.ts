import { mirrorPool } from "./database";

interface LogRow { sequence: string; transaction_id: string; payload: string; digest: string }

export function encodePage(rows: LogRow[], offset: number, limit: number) {
    const events = [];
    let remaining = limit - 256;
    for (const row of rows) {
        const base = { sequence: row.sequence, transaction: row.transaction_id, digest: row.digest };
        if (offset >= row.payload.length) throw new RangeError("Invalid offset");
        const size = Buffer.byteLength(JSON.stringify(row.payload)) + 256;
        if (offset || size > remaining) {
            if (events.length) break;
            const chunk = row.payload.slice(offset, offset + Math.floor(limit / 8));
            return { events, event: { ...base, chunk, offset, nextOffset: offset + chunk.length,
                complete: offset + chunk.length === row.payload.length } };
        }
        events.push({ ...base, payload: row.payload });
        remaining -= size;
    }
    return { events, event: null };
}

export async function readPage(cursor: string, highWater: string, offset: number, limit: number) {
    const rows = await mirrorPool.query(`WITH sizes AS MATERIALIZED (
        SELECT l.sequence, octet_length(l.payload) AS bytes FROM private.mirror_log l
        WHERE l.sequence>$1 AND l.sequence<=$2 ORDER BY l.sequence LIMIT $3
    ), bounded AS (
        SELECT sequence, sum(bytes) OVER (ORDER BY sequence) AS total FROM sizes
    ) SELECT l.sequence::text, l.transaction_id, l.payload, l.digest
        FROM bounded b JOIN private.mirror_log l USING(sequence)
        WHERE b.total <= $4 OR b.sequence=$1::bigint+1 ORDER BY l.sequence`, [cursor, highWater, offset ? 1 : 100, limit]);
    return encodePage(rows.rows, offset, limit);
}
