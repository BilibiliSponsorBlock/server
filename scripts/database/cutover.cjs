#!/usr/bin/env node
// Run with PGHOST/PGPORT/PGUSER and .pgpass or PGPASSFILE (or PGPASSWORD).
// All writers must be stopped before merge/rollback. Staging databases are retained.
const { Client } = require('pg');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const quote = (s) => '"' + s.replaceAll('"', '""') + '"';
const ident = (s) => {
    if (!/^[a-zA-Z_][a-zA-Z0-9_]{0,62}$/.test(s || '')) throw new Error('Use simple database/role names, at most 63 characters');
    return s;
};
function command(binary, args) {
    execFileSync(binary, args, { stdio: ['ignore', 'ignore', 'inherit'] });
}
async function connect(database) {
    const client = new Client({ database, connectionTimeoutMillis: 10000 });
    await client.connect();
    return client;
}
async function withDB(database, fn) {
    const client = await connect(database);
    try { return await fn(client); } finally { await client.end(); }
}
async function fresh(database, owner) {
    ident(database); ident(owner);
    await withDB(process.env.PGMAINTENANCE_DB || 'postgres', async (c) => {
        // CREATE DATABASE deliberately fails if the database already exists.
        await c.query(`CREATE DATABASE ${quote(database)} OWNER ${quote(owner)}`);
    });
}
async function absent(database, schema) {
    await withDB(database, async (c) => {
        const { rows } = await c.query('SELECT 1 FROM pg_namespace WHERE nspname=$1', [schema]);
        if (rows.length) throw new Error(`${database}.${schema} already exists; refusing to overwrite`);
    });
}
function restore(file, database, owner) {
    const fd = fs.openSync(file, 'r');
    const magic = Buffer.alloc(5);
    try { fs.readSync(fd, magic, 0, 5, 0); } finally { fs.closeSync(fd); }
    if (magic.toString() === 'PGDMP') {
        command('pg_restore', ['--exit-on-error', '--single-transaction', '--no-owner', '--no-acl', '--no-publications', '--no-subscriptions', ...(owner ? ['--role', owner] : []), '-d', database, file]);
    } else {
        // Production backup.sh historically produces plain SQL, despite the .dump suffix.
        // Only restore trusted backups; original owner roles must exist on this server.
        command('psql', ['-X', '-v', 'ON_ERROR_STOP=1', '--single-transaction', '-d', database, '-f', file]);
    }
}
function dump(database, schema, file, schemaOnly = false) {
    command('pg_dump', ['-Fc', '--no-publications', '--no-subscriptions', '--schema', schema,
        ...(schemaOnly ? ['--schema-only'] : []), '-d', database, '-f', file]);
}
async function manifest(database, schema) {
    return withDB(database, async (c) => {
        const { rows: tables } = await c.query("SELECT tablename FROM pg_tables WHERE schemaname=$1 ORDER BY tablename", [schema]);
        const result = { tables: {}, sequences: {} };
        for (const { tablename } of tables) {
            // Order-independent full-row checks, without loading rows into Node or string_agg.
            const { rows } = await c.query(`SELECT count(*)::text AS count,
                coalesce(sum(('x'||substr(md5(row_to_json(t)::text),1,16))::bit(64)::bigint::numeric),0)::text AS hash1,
                coalesce(sum(('x'||substr(md5(row_to_json(t)::text),17,16))::bit(64)::bigint::numeric),0)::text AS hash2
                FROM ${quote(schema)}.${quote(tablename)} t`);
            result.tables[tablename] = rows[0];
        }
        const { rows: sequences } = await c.query('SELECT sequencename FROM pg_sequences WHERE schemaname=$1 ORDER BY sequencename', [schema]);
        for (const { sequencename } of sequences) {
            result.sequences[sequencename] = (await c.query(`SELECT last_value::text, is_called FROM ${quote(schema)}.${quote(sequencename)}`)).rows[0];
        }
        return result;
    });
}
async function verify(source, sourceSchema, target, targetSchema) {
    const expected = await manifest(source, sourceSchema);
    const actual = await manifest(target, targetSchema);
    if (JSON.stringify(expected) !== JSON.stringify(actual)) throw new Error('Table data or sequence verification failed');
    console.log(JSON.stringify({ verified: true, source, sourceSchema, target, targetSchema, ...actual }, null, 2));
}
async function main() {
    const [mode, ...args] = process.argv.slice(2);
    if (mode === 'verify' && args.length === 4) return verify(...args);
    if (!['merge', 'rollback', 'mirror-schema'].includes(mode) || args.length !== (mode === 'mirror-schema' ? 3 : 4)) {
        throw new Error('Usage: cutover.cjs merge PRIVATE_DUMP TARGET_DB STAGE_DB OWNER | rollback SOURCE_DB NEW_PRIVATE_DB STAGE_DB OWNER | mirror-schema SOURCE_DB MIRROR_DB OWNER | verify SOURCE_DB SOURCE_SCHEMA TARGET_DB TARGET_SCHEMA');
    }
    const [source, target] = args;
    const stage = mode === 'mirror-schema' ? null : args[2];
    const owner = args[mode === 'mirror-schema' ? 2 : 3];
    [target, owner, ...(stage ? [stage] : [])].forEach(ident);
    if (stage && !stage.startsWith('bsb_cutover_')) throw new Error('STAGE_DB must start with bsb_cutover_');
    if (new Set([source, target, stage]).size !== 3) throw new Error('Source, target and staging must be different');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bsb-cutover-'));
    const archive = path.join(dir, 'schema.dump');
    try {
        if (mode === 'merge') {
            fs.accessSync(source, fs.constants.R_OK);
            await absent(target, 'private');
            await fresh(stage, owner);
            restore(source, stage);
            await withDB(stage, async (c) => {
                const version = (await c.query("SELECT value FROM public.config WHERE key='version'")).rows[0]?.value;
                if (version !== '15') throw new Error(`Expected private schema version 15, got ${version}`);
                await c.query('ALTER SCHEMA public RENAME TO private');
            });
            dump(stage, 'private', archive);
            restore(archive, target, owner);
            await verify(stage, 'private', target, 'private');
        } else if (mode === 'rollback') {
            dump(source, 'private', archive);
            await fresh(stage, owner);
            restore(archive, stage, owner);
            await withDB(stage, async (c) => {
                await c.query('DROP SCHEMA public'); // Fresh staging only, no CASCADE.
                await c.query('ALTER SCHEMA private RENAME TO public');
            });
            dump(stage, 'public', archive);
            await fresh(target, owner);
            await withDB(target, (c) => c.query('DROP SCHEMA public')); // Fresh target only.
            restore(archive, target, owner);
            await verify(source, 'private', target, 'public');
        } else {
            // Copy DDL and its version only; private business replication is sponsorTimes alone.
            const version = await withDB(source, async (c) =>
                (await c.query("SELECT value FROM private.config WHERE key='version'")).rows[0]?.value);
            if (!/^\d+$/.test(version || '')) throw new Error('Missing or invalid private schema version');
            await absent(target, 'private');
            dump(source, 'private', archive, true);
            restore(archive, target, owner);
            await withDB(target, (c) => c.query("INSERT INTO private.config (key,value) VALUES ('version',$1)", [version]));
            console.log('Mirror private schema created. Copy subscribed tables before starting the app.');
        }
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}
if (require.main === module) main().catch((error) => { console.error(error.message); process.exitCode = 1; });
module.exports = { manifest, verify, withDB, fresh, dump, restore, quote, command };
