import { db } from "./databases";
import { AtomicStatement } from "./IDatabase";

export async function executeAtomicBatch(statements: AtomicStatement[], stillOwned: () => Promise<boolean>): Promise<void> {
    if (!await stillOwned()) throw new Error("cid_migration_lease_lost");
    await db.transaction(async (client) => {
        await client.query("SET LOCAL statement_timeout = '15s'");
        await client.query("SET LOCAL lock_timeout = '5s'");
        for (const statement of statements) {
            let index = 0;
            const result = await client.query(statement.query.replace(/\?/g, () => `$${++index}`), statement.params);
            if (statement.expected && result.rows[0]?.[statement.expected.field] !== statement.expected.value) {
                throw new Error("cid_migration_snapshot_changed");
            }
        }
        if (!await stillOwned()) throw new Error("cid_migration_lease_lost");
    });
}
