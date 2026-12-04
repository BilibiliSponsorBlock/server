#!/usr/bin/env node
// PG* and PGDATABASE point at the merged local lab, LAB_DIR is a new output directory.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
process.env.TEST_POSTGRES = '1';
const { config } = require('../../dist/src/config');
Object.assign(config.postgres, { host: process.env.PGHOST, port: Number(process.env.PGPORT || 5432), user: process.env.PGUSER, password: process.env.PGPASSWORD, db: process.env.PGDATABASE });
config.createDatabaseIfNotExist = false;
config.redis.enabled = false;
config.redisRead.enabled = false;
config.dumpDatabase.enabled = true;
config.dumpDatabase.appExportPath = path.resolve(process.env.LAB_DIR);
config.dumpDatabase.tables = [{ name: 'config' }, { name: 'sponsorTimes' }];
config.dumpDatabase.s3Upload = { enabled: false };
const { initDb, db, privateDB } = require('../../dist/src/databases/databases');
async function main() {
    assert.match(config.postgres.db, /^bsb_cutover_/);
    fs.mkdirSync(config.dumpDatabase.appExportPath, { mode: 0o700 });
    await initDb();
    const route = require('../../dist/src/routes/dumpDatabase').default;
    const response = { status() { return this; }, send() {}, sendStatus(code) { throw new Error(`HTTP ${code}`); } };
    await route({},response,false);
    const files = fs.readdirSync(config.dumpDatabase.appExportPath);
    const csv = fs.readFileSync(path.join(config.dumpDatabase.appExportPath,files.find(f=>f.startsWith('config_'))),'utf8');
    assert.match(csv,/public-kept/); assert.doesNotMatch(csv,/private-kept|synthetic-access|synthetic-refresh/);
    const { dumpDatabase } = require('../../dist/src/cronjob/dumpDatabase');
    await dumpDatabase();
    const zip = path.join(config.dumpDatabase.appExportPath,'database.zip');
    assert.deepEqual(execFileSync('unzip',['-Z1',zip],{encoding:'utf8'}).trim().split('\n').sort(),['config.csv','sponsorTimes.csv']);
    const zippedCsv = execFileSync('unzip',['-p',zip,'config.csv'],{encoding:'utf8'});
    assert.match(zippedCsv,/public-kept/); assert.doesNotMatch(zippedCsv,/private-kept|synthetic-access|synthetic-refresh/);
    console.log('PASS HTTP CSV and cron ZIP exports use configured database and public schema');
}
main().catch(e=>{console.error(e);process.exitCode=1;}).finally(async()=>{await db.close();await privateDB.close();});
