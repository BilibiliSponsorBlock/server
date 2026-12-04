#!/usr/bin/env node
// Disposable PostgreSQL with wal_level=logical only. Never changes server settings.
// PG* points to the disposable server. Argument is the merged backup from rehearse.cjs.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { manifest, withDB, fresh, restore, quote, command } = require('./cutover.cjs');
const prefix = `bsb_cutover_${Date.now()}`;
const source = `${prefix}_source`, mirror = `${prefix}_mirror`, reader = `${prefix}_reader`, repl = `${prefix}_repl`;
const pub = `${prefix}_pub`, sub = `${prefix}_sub`, slot = `${prefix}_slot`;
const owner = process.env.PGUSER;
const oldSource = `${prefix}_oldsource`, oldMirror = `${prefix}_oldmirror`;
const oldPub = `${prefix}_oldpub`, oldSub = `${prefix}_oldsub`, oldSlot = `${prefix}_oldslot`;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-`));
async function waitFor(check, label) {
    const deadline = Date.now() + 60000;
    do {
        if (await check()) return;
        await new Promise(resolve => setTimeout(resolve, 250));
    } while (Date.now() < deadline);
    throw new Error(`Timed out: ${label}`);
}
function sqlFile(file, database, variables) {
    command('psql', ['-X', '-d', database, ...Object.entries(variables).flatMap(([key,value]) => ['-v', `${key}=${value}`]), '-f', path.join(__dirname,file)]);
}
async function main() {
    assert.equal(await withDB('postgres', async c => (await c.query('SHOW wal_level')).rows[0].wal_level), 'logical');
    await fresh(source, owner); await fresh(mirror, owner);
    restore(process.argv[2], source, owner);
    command('pg_dump',['-Fc','--exclude-schema=private','--schema-only','-d',source,'-f',path.join(dir,'public.dump')]);
    restore(path.join(dir,'public.dump'),mirror,owner);
    await withDB(source,async c=>{
        await c.query(`CREATE ROLE ${quote(reader)} LOGIN PASSWORD 'synthetic-reader'`);
        await c.query(`CREATE ROLE ${quote(repl)} LOGIN REPLICATION PASSWORD 'synthetic-repl'`);
        await c.query(`GRANT USAGE ON SCHEMA public TO ${quote(repl)}`);
        await c.query(`GRANT SELECT ON ALL TABLES IN SCHEMA public TO ${quote(repl)}`);
        const tables=(await c.query("SELECT tablename FROM pg_tables WHERE schemaname='public'")).rows.map(r=>`public.${quote(r.tablename)}`);
        await c.query(`CREATE PUBLICATION ${quote(pub)} FOR TABLE ${tables.join(',')}`);
        await c.query("SELECT pg_create_logical_replication_slot($1,'pgoutput')",[slot]);
    });
    // Server-internal endpoint; docker host port is only used by this driver.
    const conninfo=`host=127.0.0.1 port=5432 dbname=${source} user=${repl} password=synthetic-repl`;
    await withDB(mirror,async c=>{
        await c.query(`GRANT USAGE ON SCHEMA public TO ${quote(reader)}`);
        await c.query(`GRANT SELECT ON ALL TABLES IN SCHEMA public TO ${quote(reader)}`);
        await c.query(`CREATE SUBSCRIPTION ${quote(sub)} CONNECTION '${conninfo}' PUBLICATION ${quote(pub)} WITH (create_slot=false,slot_name='${slot}',copy_data=true)`);
    });
    const ready = async () => withDB(mirror,async c=>Number((await c.query("SELECT count(*) AS n FROM pg_subscription_rel WHERE srsubstate <> 'r'")).rows[0].n)===0);
    await waitFor(ready,'public initial copy');
    assert.deepEqual((await manifest(source,'public')).tables,(await manifest(mirror,'public')).tables);
    console.log('PASS original public subscription initial copy');
    // Existing deployments also have a separate private database with a one-table subscription.
    await fresh(oldSource,owner); await fresh(oldMirror,owner);
    const legacyTable = 'CREATE TABLE public."sponsorTimes" (id serial PRIMARY KEY, "videoID" text, "hashedIP" text, "timeSubmitted" numeric, service text, cid text)';
    await withDB(oldSource,async c=>{
        await c.query(legacyTable);
        await c.query(`INSERT INTO public."sponsorTimes" ("videoID",cid) VALUES ('legacy','456')`);
        await c.query(`CREATE PUBLICATION ${quote(oldPub)} FOR TABLE public."sponsorTimes"`);
        await c.query(`GRANT SELECT ON public."sponsorTimes" TO ${quote(repl)}`);
        await c.query("SELECT pg_create_logical_replication_slot($1,'pgoutput')",[oldSlot]);
    });
    await withDB(oldMirror,async c=>{
        await c.query(legacyTable);
        const oldConn = `host=127.0.0.1 port=5432 dbname=${oldSource} user=${repl} password=synthetic-repl`;
        await c.query(`CREATE SUBSCRIPTION ${quote(oldSub)} CONNECTION '${oldConn}' PUBLICATION ${quote(oldPub)} WITH (create_slot=false,slot_name='${oldSlot}')`);
    });
    await waitFor(()=>withDB(oldMirror,async c=>(await c.query('SELECT 1 FROM public."sponsorTimes"')).rowCount===1),'old private initial copy');

    command(process.execPath,[path.join(__dirname,'cutover.cjs'),'mirror-schema',source,mirror,owner]);
    sqlFile('mirror-publish.sql',source,{publication:pub,replication_role:repl});
    sqlFile('mirror-publish.sql',source,{publication:pub,replication_role:repl}); // Idempotent.
    sqlFile('mirror-refresh.sql',mirror,{subscription:sub,reader_role:reader});
    await waitFor(ready,'private initial copy');
    const mainPrivate = (await manifest(source,'private')).tables;
    const mirrorPrivate = (await manifest(mirror,'private')).tables;
    assert.deepEqual(mirrorPrivate.sponsorTimes,mainPrivate.sponsorTimes);
    assert.equal(await withDB(mirror,async c=>(await c.query("SELECT value FROM private.config WHERE key='version'")).rows[0].value),
        await withDB(source,async c=>(await c.query("SELECT value FROM private.config WHERE key='version'")).rows[0].value));
    assert.equal(mirrorPrivate.config.count,'1');
    assert.equal(await withDB(source,async c=>(await c.query("SELECT 1 FROM pg_publication_tables WHERE pubname=$1 AND schemaname='private' AND tablename <> 'sponsorTimes'",[pub])).rowCount),0);
    await withDB(source,async c=>{
        await c.query(`SET ROLE ${quote(repl)}`);
        await assert.rejects(c.query('SELECT * FROM private.config'), /permission denied/);
    });
    for(const [table,state] of Object.entries(mirrorPrivate)) if(!['sponsorTimes','config'].includes(table)) assert.equal(state.count,'0');
    assert.deepEqual((await manifest(source,'public')).tables,(await manifest(mirror,'public')).tables);
    console.log('PASS extend existing subscription, only private sponsorTimes copied, schema version local');

    // Restore the accidentally expanded scope on an already-running subscriber.
    await withDB(source,async c=>{
        await c.query(`GRANT SELECT ON private.config TO ${quote(repl)}`);
        await c.query(`ALTER PUBLICATION ${quote(pub)} ADD TABLE private.config`);
    });
    await withDB(mirror,c=>c.query(`ALTER SUBSCRIPTION ${quote(sub)} REFRESH PUBLICATION WITH (copy_data=false)`));
    sqlFile('mirror-publish.sql',source,{publication:pub,replication_role:repl});
    sqlFile('mirror-refresh.sql',mirror,{subscription:sub,reader_role:reader});
    assert.equal(await withDB(mirror,async c=>(await c.query("SELECT 1 FROM pg_subscription_rel WHERE srrelid='private.config'::regclass")).rowCount),0);
    await withDB(source,c=>c.query("UPDATE private.config SET value='16' WHERE key='version'"));

    await withDB(source,c=>c.query("INSERT INTO private.\"sponsorTimes\" (\"videoID\",\"hashedIP\",\"timeSubmitted\",cid) VALUES ('later-video','later-hash',999,'789')"));
    await waitFor(()=>withDB(mirror,async c=>(await c.query('SELECT 1 FROM private."sponsorTimes" WHERE cid=$1',['789'])).rowCount===1),'insert replay');
    assert.equal(await withDB(mirror,async c=>(await c.query("SELECT value FROM private.config WHERE key='version'")).rows[0].value),'15');
    console.log('PASS remove config from a live subscription while retaining local version metadata');
    await withDB(source,c=>c.query("UPDATE private.\"sponsorTimes\" SET cid='790' WHERE cid='789'"));
    await waitFor(()=>withDB(mirror,async c=>(await c.query('SELECT 1 FROM private."sponsorTimes" WHERE cid=$1',['790'])).rowCount===1),'update replay');
    await withDB(source,c=>c.query("DELETE FROM private.\"sponsorTimes\" WHERE cid='790'"));
    await waitFor(()=>withDB(mirror,async c=>(await c.query('SELECT 1 FROM private."sponsorTimes" WHERE cid=$1',['790'])).rowCount===0),'delete replay');
    console.log('PASS ongoing private insert/update/delete replay');
    sqlFile('mirror-retire-private.sql',oldMirror,{subscription:oldSub});
    assert.equal(await withDB(source,async c=>(await c.query('SELECT 1 FROM pg_replication_slots WHERE slot_name=$1',[oldSlot])).rowCount),0);
    assert.equal(await withDB(oldMirror,async c=>(await c.query('SELECT 1 FROM public."sponsorTimes"')).rowCount),1);
    console.log('PASS retire old private subscription and slot while preserving old mirror data');
    await withDB(mirror,async c=>{
        await c.query(`SET ROLE ${quote(reader)}`);
        await c.query('SELECT * FROM private."sponsorTimes"');
        await assert.rejects(c.query('SELECT * FROM private.votes'), /permission denied/);
        await assert.rejects(c.query('SELECT * FROM private."oauthLicenseKeys"'), /permission denied/);
        await assert.rejects(c.query("INSERT INTO public.config VALUES ('reader','no')"),/permission denied/);
    });
    console.log('PASS mirror reader privileges exclude vote identity and tokens, deny writes');
    await withDB(mirror,c=>c.query(`DROP SUBSCRIPTION ${quote(sub)}`));
    console.log('PASS subscription and remote slot removed');
    fs.writeFileSync(path.join(dir,'databases.json'),JSON.stringify({source,mirror,reader,repl},null,2));
    console.log(`Logical lab retained on disposable server: ${dir}`);
}
main().catch(e=>{ console.error(e);process.exitCode=1; });
