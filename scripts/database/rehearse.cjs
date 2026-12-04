#!/usr/bin/env node
// Local lab only. PG* selects the server; all created databases use bsb_cutover_* names.
// npm run tsc first. Requires pg_dump/pg_restore/psql/restic in PATH.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { manifest, verify, withDB, fresh, restore, command, quote } = require('./cutover.cjs');
const root = path.resolve(__dirname, '../..');
process.env.TEST_POSTGRES = '1';
const { config } = require('../../dist/src/config');
const { Postgres } = require('../../dist/src/databases/Postgres');
const prefix = `bsb_cutover_${Date.now()}`;
const owner = process.env.PGUSER;
const names = { oldMain: `${prefix}_oldmain`, oldPrivate: `${prefix}_oldprivate`, main: `${prefix}_main`, stage: `${prefix}_stage`, restored: `${prefix}_restored`, reverse: `${prefix}_reverse`, rollback: `${prefix}_rollback`, mirror: `${prefix}_mirror` };
const dir = path.resolve(process.env.LAB_DIR || `/tmp/${prefix}`);
fs.mkdirSync(dir, { mode: 0o700 });
fs.writeFileSync(path.join(dir, 'databases.json'), JSON.stringify(names, null, 2));
const connection = { ...config.postgres, host: process.env.PGHOST, port: Number(process.env.PGPORT || 5432), user: owner, password: process.env.PGPASSWORD, max: 2 };
function adapter(database, schema, privateTables, readOnly = false, create = true, replica) {
    return new Postgres({ dbSchemaFileName: path.join(root, privateTables ? 'databases/_private.db.sql' : 'databases/_sponsorTimes.db.sql'),
        dbSchemaFolder: path.join(root, 'databases'), fileNamePrefix: privateTables ? 'private' : 'sponsorTimes', schema,
        readOnly, createDbIfNotExists: create, postgres: { ...connection, database }, postgresReadOnly: { ...config.postgresReadOnly, ...connection, database: replica, enabled: !!replica } });
}
function cutover(...args) { command(process.execPath, [path.join(__dirname, 'cutover.cjs'), ...args]); }
async function main() {
    for (const name of [names.oldMain, names.oldPrivate, names.main, names.restored, names.mirror]) await fresh(name, owner);
    const main = adapter(names.oldMain, 'public', false);
    const secret = adapter(names.oldPrivate, 'public', true);
    try {
        await main.init(); await secret.init();
        await main.prepare('run', "INSERT INTO config VALUES ('cutover-marker','public-kept')");
        for (const [uuid, cid] of [['lab-segment','456'],['lab-segment-p2','789']]) {
            await main.prepare('run', 'INSERT INTO "sponsorTimes" ("videoID","startTime","endTime",votes,"UUID","userID","timeSubmitted",views,category,"shadowHidden",service,cid,"hashedVideoID") VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
                ['BV-lab',1,10,1,uuid,'lab-user',123,5,'sponsor',0,'Bilibili',cid,'lab-video-hash']);
        }
        await main.prepare('run', 'INSERT INTO "categoryVotes" ("UUID",category,votes) VALUES (?,?,?)',['lab-segment','intro',1]);
        await main.prepare('run', 'INSERT INTO "portVideo" ("bvID","ytbID","biliDuration","ytbDuration","UUID","userID","timeSubmitted","hashedBvID",cid) VALUES (?,?,?,?,?,?,?,?,?)',
            ['BV-lab','yt-lab',100,100,'lab-port','lab-user',123,'lab-video-hash','456']);
        await secret.prepare('run', "INSERT INTO config VALUES ('cutover-marker','private-kept')");
        await secret.prepare('run', 'INSERT INTO votes ("UUID","userID","hashedIP",type) VALUES (?, ?, ?, ?)', ['lab-segment', 'lab-user', 'lab-hash', 1]);
        await secret.prepare('run', 'INSERT INTO "sponsorTimes" ("videoID","hashedIP","timeSubmitted",service,cid) VALUES (?, ?, ?, ?, ?)', ['BV-lab', 'lab-hash', 123, 'Bilibili', '456']);
        await secret.prepare('run', 'INSERT INTO "oauthLicenseKeys" VALUES (?, ?, ?, ?)', ['lab-license','synthetic-access','synthetic-refresh',100]);
        await secret.prepare('run', 'INSERT INTO "categoryVotes" ("UUID","userID","hashedIP",category,"timeSubmitted") VALUES (?,?,?,?,?)',['lab-segment','lab-user','lab-hash','intro',123]);
        await secret.prepare('run', 'INSERT INTO "portVideo" VALUES (?,?,?,?,?)',['BV-lab','lab-port','lab-hash',123,'456']);
        await secret.prepare('run', 'INSERT INTO "portVideoVotes" ("bvID","UUID",type,"userID","hashedIP","timeSubmitted") VALUES (?,?,?,?,?,?)',['BV-lab','lab-port',1,'lab-user','lab-hash',123]);
        await secret.prepare('run', 'INSERT INTO "licenseKeys" VALUES (?,?,?)',['lab-license',123,'synthetic']);
        await secret.prepare('run', 'INSERT INTO "userNameLogs" ("userID","newUserName","oldUserName","updatedByAdmin","updatedAt") VALUES (?,?,?,?,?)',['lab-user','new','old',false,123]);
        await secret.prepare('run', 'INSERT INTO "tempVipLog" ("issuerUserID","targetUserID",enabled,"updatedAt") VALUES (?,?,?,?)',['lab-admin','lab-user',true,123]);
    } finally { await main.close(); await secret.close(); }
    const unmigrated = adapter(names.oldMain, 'private', true);
    try { await assert.rejects(unmigrated.init(), /Missing private schema/); } finally { await unmigrated.close(); }
    assert.equal(await withDB(names.oldMain, async c => (await c.query("SELECT 1 FROM pg_namespace WHERE nspname='private'")).rowCount), 0);
    console.log('PASS existing public database cannot silently initialize an empty private schema');
    // Same commands and plain SQL format as the production backup script before this change.
    command('pg_dump', ['-f', path.join(dir, 'sponsorTimes.dump'), names.oldMain]);
    command('pg_dump', ['-f', path.join(dir, 'privateDB.dump'), names.oldPrivate]);
    restore(path.join(dir, 'sponsorTimes.dump'), names.main);
    const publicBefore = await manifest(names.main, 'public');
    cutover('merge', path.join(dir, 'privateDB.dump'), names.main, names.stage, owner);
    await verify(names.oldPrivate, 'public', names.main, 'private');
    assert.deepEqual(await manifest(names.main, 'public'), publicBefore);
    assert.throws(() => cutover('merge', path.join(dir, 'privateDB.dump'), names.main, `${prefix}_refuse`, owner));
    console.log('PASS old plain SQL backup -> merged schemas, public unchanged, repeat refused');

    const mergedMain = adapter(names.main, 'public', false, false, false);
    const mergedPrivate = adapter(names.main, 'private', true, false, false);
    try {
        await mergedMain.init(); await mergedPrivate.init();
        assert.equal((await mergedMain.prepare('get', "SELECT value FROM config WHERE key='cutover-marker'")).value, 'public-kept');
        assert.equal((await mergedPrivate.prepare('get', "SELECT value FROM config WHERE key='cutover-marker'")).value, 'private-kept');
        await mergedPrivate.prepare('run', 'INSERT INTO votes ("UUID","userID","hashedIP",type) VALUES (?, ?, ?, ?)', ['after-cutover','lab-user','lab-hash',0]);
        assert.equal((await mergedPrivate.prepare('get', "SELECT max(id) AS id FROM votes")).id, 2);
        await assert.rejects(mergedMain.transaction(async (c) => {
            await c.query("INSERT INTO public.config VALUES ('tx-test','x')");
            await c.query("INSERT INTO private.config VALUES ('version','duplicate')");
        }));
        assert.equal(await mergedMain.prepare('get', "SELECT value FROM config WHERE key='tx-test'"), undefined);
    } finally { await mergedMain.close(); await mergedPrivate.close(); }
    console.log('PASS new adapters, private sequences, cross-schema rollback');

    // Real restic local repository, no production repository or upload credentials.
    const backupEnv = { ...process.env, PGDATABASE: names.main, DUMP_DIR: path.join(dir, 'new-dump'), RESTIC_REPOSITORY: path.join(dir, 'restic'), RESTIC_PASSWORD: 'local-synthetic-lab-only' };
    execFileSync('restic', ['init'], { env: backupEnv, stdio: 'ignore' });
    execFileSync('sh', [path.join(root, 'containers/backup-db/backup.sh')], { env: backupEnv, stdio: 'inherit' });
    execFileSync('restic', ['restore', 'latest', '--target', path.join(dir, 'restic-restore')], { env: backupEnv, stdio: 'ignore' });
    restore(path.join(dir, 'restic-restore', backupEnv.DUMP_DIR, 'database.dump'), names.restored, owner);
    await verify(names.main, 'public', names.restored, 'public');
    await verify(names.main, 'private', names.restored, 'private');
    console.log('PASS merged pg_dump -> restic -> restore, both schemas and sequences');
    for (const [schema, privateTables] of [['public',false],['private',true]]) {
        const replicated = adapter(names.main,schema,privateTables,true,false,names.restored);
        try {
            await replicated.init();
            const row = await replicated.prepare('get','SELECT current_database() AS db, current_schema() AS schema',[],{useReplica:true,forceReplica:true});
            assert.equal(row.db,names.restored); assert.equal(row.schema,schema);
            await assert.rejects(replicated.prepare('get',"INSERT INTO config VALUES ('replica-write','no') RETURNING *",[],{useReplica:true,forceReplica:true}));
        } finally { await replicated.close(); }
    }
    console.log('PASS forced read-replica routing uses the same database layout and readonly options');

    cutover('rollback', names.main, names.rollback, names.reverse, owner);
    await verify(names.main, 'private', names.rollback, 'public');
    const rollback = adapter(names.rollback, 'public', true, false, false);
    try {
        await rollback.init();
        await rollback.prepare('run', 'INSERT INTO votes ("UUID","userID","hashedIP",type) VALUES (?, ?, ?, ?)', ['after-rollback','lab-user','lab-hash',0]);
        assert.equal((await rollback.prepare('get', 'SELECT max(id) AS id FROM votes')).id, 3);
    } finally { await rollback.close(); }
    console.log('PASS reverse migration preserves post-cutover writes and next sequence value');

    command('pg_dump', ['-Fc','--exclude-schema=private','-d',names.main,'-f',path.join(dir,'public.dump')]);
    restore(path.join(dir,'public.dump'),names.mirror,owner);
    cutover('mirror-schema', names.main, names.mirror, owner);
    const initialized = adapter(names.mirror,'private',true,true,false);
    try {
        await initialized.init();
        assert.equal((await initialized.prepare('get', "SELECT value FROM config WHERE key='version'")).value, '15');
        assert.equal(await initialized.prepare('get', "SELECT value FROM config WHERE key='cutover-marker'"), undefined);
    } finally { await initialized.close(); }
    // Offline schema/reader test here. Logical replication is exercised separately with wal_level=logical.
    for (const [schema, privateTables] of [['public',false],['private',true]]) {
        const reader = adapter(names.mirror,schema,privateTables,true,false);
        try {
            await reader.init();
            await assert.rejects(reader.prepare('run', "DELETE FROM config"), /read-only/);
            await assert.rejects(reader.prepare('get', "INSERT INTO config VALUES ('reader-write','no') RETURNING *"));
            await assert.rejects(reader.transaction(async () => {}), /read-only/);
        } finally { await reader.close(); }
    }
    await withDB(names.mirror, c => c.query('DROP TABLE private.config'));
    const missing = adapter(names.mirror,'private',true,true,false);
    try { await assert.rejects(missing.init(), /does not exist/); } finally { await missing.close(); }
    console.log('PASS mirror readonly connections, missing private table fails closed');
    console.log(`Lab retained for inspection: ${dir}`);
}
main().catch(e => { console.error(e); process.exitCode = 1; });
