// Compare local processes against the same synthetic dataset. No production services.
const { spawn, execFileSync } = require('node:child_process');
const { once } = require('node:events');
const { resolve } = require('node:path');
const { readFileSync } = require('node:fs');
const JSON5 = require('json5');
const { createHash, randomInt } = require('node:crypto');
const { Client } = require('pg');
const assert = require('node:assert/strict');
const http = require('node:http');
if (process.env.BSB_GO_TEST !== '1' || process.env.postgres_host !== '127.0.0.1' || process.env.redis_socket_host !== '127.0.0.1') {
    throw Error('Use isolated localhost services');
}
const database = `bsb_test_read_${process.pid}_${Date.now()}`;
const env = {
    ...process.env, TEST_POSTGRES: '1', userCounterURL: '', postgres_db: database, postgres_sslmode: 'disable',
    redis_enabled: 'true', redisRateLimit: 'false', port: '0', mode: 'test', mirror_enabled: 'false',
};
const cfg = JSON5.parse(readFileSync(resolve(__dirname, '../config/ci.json5'), 'utf8'));
const fixture = new Client({
    host: '127.0.0.1', user: env.postgres_user || cfg.postgres.user, password: env.postgres_password || cfg.postgres.password,
    port: Number(env.postgres_port || 5432), database,
});
const sha = value => createHash('sha256').update(value).digest('hex');
const prefix = 'BV' + String(randomInt(1000000)).padStart(6, '0');
function start(go) {
    const cmd = go ? resolve(process.argv[2] || 'dist/bsb') : process.execPath;
    const params = go ? ['-config', 'config/ci.json5'] : ['-e', `
        const {config} = require('./dist/src/config');
        config.userCounterURL = null;
        const {initDb} = require('./dist/src/databases/databases');
        const {createServer} = require('./dist/src/app');
        initDb().then(() => {
            const s = createServer(() => console.log('listening on localhost:' + s.address().port));
        });`];
    const child = spawn(cmd, params, { env: { ...env, redis_database: go ? '11' : '12' }, stdio: ['ignore', 'pipe', 'pipe'] });
    return new Promise((resolve, reject) => {
        let log = '';
        const fail = () => { clearTimeout(timeout); child.kill(); reject(Error(log.slice(-1000))); };
        const timeout = setTimeout(fail, 30000);
        child.once('exit', fail);
        child.once('error', fail);
        for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => {
            log = (log + chunk).slice(-3000);
            const port = log.match(/listening on [^\n]+:(\d+)/);
            if (port) {
                clearTimeout(timeout);
                child.removeListener('exit', fail);
                resolve({ child, port: Number(port[1]) });
            }
        });
    });
}
function stats(pid) {
    const [cpu, rss] = execFileSync('ps', ['-p', String(pid), '-o', 'time=,rss='], { encoding: 'utf8' }).trim().split(/\s+/);
    return { cpu: cpu.split(':').reduce((a, v) => a * 60 + Number(v), 0), rssMiB: Math.round(Number(rss) / 1024) };
}
const agent = new http.Agent({ keepAlive: true, maxSockets: 64 });
function request(port, i) {
    const id = prefix + String((i * 31) % 1200).padStart(4, '0');
    const hash = sha(id).slice(0, 4);
    const kind = i % 100;
    const path = kind < 58 ? `videoLabels/${hash}` : kind < 77 ? `skipSegments/${hash}` : kind < 92 ? `skipSegments?videoID=${id}`
        : kind < 98 ? `portVideo/${hash}` : `lockCategories/${hash}`;
    const start = performance.now();
    return new Promise((resolve, reject) => {
        const r = http.get({ hostname: '127.0.0.1', port, path: '/api/' + path, agent }, res => {
            const chunks = [];
            res.on('data', b => chunks.push(b));
            res.on('end', () => {
                try {
                    assert.equal(res.statusCode, 200);
                    const v = JSON.parse(Buffer.concat(chunks));
                    assert(Array.isArray(v));
                    resolve({ ms: performance.now() - start, count: v.length });
                } catch (e) { reject(e); }
            });
        });
        r.on('error', reject);
        r.setTimeout(5000, () => r.destroy(Error('timeout')));
    });
}
async function bench(go) {
    const { child, port } = await start(go);
    try {
        if (go) {
            await fixture.connect();
            await fixture.query(`INSERT INTO public."sponsorTimes"("videoID",cid,"startTime","endTime",votes,locked,"UUID","userID",
                "timeSubmitted",views,category,"actionType",service,"videoDuration",reputation,"shadowHidden","hashedVideoID",hidden,description)
                SELECT vid,'1',CASE WHEN g%4=0 THEN 0 ELSE 5 END,CASE WHEN g%4=0 THEN 0 ELSE 25 END,1,0,md5(vid),md5('owner'||(g%80)),
                1,1,'sponsor',CASE WHEN g%4=0 THEN 'full' ELSE 'skip' END,'YouTube',90,0,0,encode(digest(vid,'sha256'),'hex'),0,''
                FROM (SELECT g, $1::text||lpad(g::text,4,'0') vid FROM generate_series(0,1199) g) seed`, [prefix]);
            await fixture.query('ANALYZE public."sponsorTimes"');
        }
        const runs = [];
        for (const rps of [0, 150, 500]) {
            const before = stats(child.pid);
            const start = performance.now(), work = [];
            if (!rps) {
                for (let i = 0; i < 1200; i += 20) {
                    work.push(...await Promise.all(Array.from({ length: 20 }, (_, j) => request(port, i + j))));
                }
            } else {
                for (let i = 0; i < rps * 10; i += 5) {
                    const wait = start + i * 1000 / rps - performance.now();
                    if (wait > 0) await new Promise(r => setTimeout(r, wait));
                    for (let j = 0; j < 5; j++) work.push(request(port, i + j));
                }
            }
            const result = await Promise.all(work);
            const elapsed = (performance.now() - start) / 1000, after = stats(child.pid);
            const times = result.map(r => r.ms).sort((a, b) => a - b);
            runs.push({
                rps: rps || 'first pass, 20 concurrent', requests: result.length, rows: result.reduce((n, r) => n + r.count, 0),
                p50ms: +times[Math.floor(times.length * .5)].toFixed(3), p95ms: +times[Math.floor(times.length * .95)].toFixed(3),
                cpuMs: Math.round((after.cpu - before.cpu) * 1000), oneCorePct: +((after.cpu - before.cpu) * 100 / elapsed).toFixed(2),
                rssMiB: after.rssMiB,
            });
        }
        console.log(go ? 'Go' : 'Node', runs);
        return runs;
    } finally {
        child.kill();
        await once(child, 'exit');
    }
}
(async () => {
    const a = await bench(true), b = await bench(false);
    assert.deepEqual(a.map(v => v.rows), b.map(v => v.rows));
})().catch(e => { process.exitCode = 1; console.error(e); }).finally(async () => { agent.destroy(); await fixture.end(); });
