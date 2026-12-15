// Node supplies fixtures and assertions. The executable handles every API request.
const { spawn, spawnSync, execFileSync } = require('node:child_process');
const { createServer } = require('node:http');
const { once } = require('node:events');
const { resolve } = require('node:path');
const { readFileSync } = require('node:fs');
const assert = require('node:assert/strict');
const Mocha = require('mocha');

if (process.env.BSB_GO_TEST !== '1' || process.env.postgres_host !== '127.0.0.1' || process.env.redis_socket_host !== '127.0.0.1') {
    throw Error('Only run on isolated local services');
}
const binary = resolve(process.argv[2] || 'dist/bsb');
const args = ['-config', 'config/ci.json5'];
const mode = process.argv[3];
const suites = {
    api: `addUserAsVIP getIsUserVIP getLockCategories getLockCategoriesByHash getLockReason getSavedTimeForUser
          getSearchSegments getSearchSegments4xx getSkipSegments getSkipSegmentsByHash getUserID getUserInfo getUsername
          getUserStats getViewsForUser postClearCache postPurgeAllSegments postSkipSegments postSkipSegments400
          postSkipSegmentsAutomod postSkipSegmentsDuration postSkipSegmentsLocked postSkipSegmentsShadowban
          postSkipSegmentsUserAgent postSkipSegmentsWarnings postWarning segmentShift shadowBanUser shadowBanUser4xx unBan voteOnSponsorTime`,
    names: 'setUsername',
    privateNames: 'setUsernamePrivate',
    extra: 'getSegmentInfo getVideoLabels getVideoLabelByHash lockCategoriesHttp getReady',
};
if (!mode) {
    let failed = false;
    for (const group of Object.keys(suites)) {
        const r = spawnSync(process.execPath, [__filename, binary, group], { stdio: 'inherit' });
        failed ||= r.status !== 0;
    }
    process.exit(failed ? 1 : 0);
}
assert(Object.hasOwn(suites, mode));
Object.assign(process.env, {
    TEST_POSTGRES: '1', postgres_db: `bsb_test_go_http_${process.pid}_${Date.now()}`,
    redis_clientCacheSize: '0', redis_database: '10', redis_enabled: String(mode !== 'api'), port: '0',
});
require('ts-node/register/transpile-only');
const { getVideoDetailsMock } = require('../test/mocks/videoDetailsMock');
const { initDb, db, privateDB } = require('../src/databases/databases');
const { client } = require('../test/utils/httpClient');
const api = createServer(async (req, res) => {
    const v = await getVideoDetailsMock(new URL(req.url, 'http://localhost').searchParams.get('bvid'));
    const data = v && {
        owner: { mid: v.authorId, name: v.authorName }, title: v.title, pubdate: v.published,
        pages: v.page.map(p => ({ ...p, cid: Number(p.cid) })),
    };
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ code: v ? 0 : -404, data }));
});
let child;
async function start(env) {
    child = spawn(binary, args, { env, stdio: ['ignore', 'ignore', 'pipe'] });
    const port = await new Promise((yes, no) => {
        let buf = '';
        const timer = setTimeout(() => no(Error('Go startup timeout')), 15000);
        child.once('error', no);
        child.once('exit', () => { clearTimeout(timer); no(Error(buf.slice(-800))); });
        child.stderr.on('data', b => {
            buf = (buf + b).slice(-2000);
            const m = buf.match(/BSB Go listening on .*:(\d+)/);
            if (m) { clearTimeout(timer); yes(m[1]); }
        });
    });
    client.defaults.baseURL = `http://127.0.0.1:${port}`;
    execFileSync(binary, [...args, '-healthcheck'], { env: { ...env, port }, timeout: 6000 });
    assert.equal((await client.get('/api/status')).data.db, 47);
}
async function stop() {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, 'exit');
    child.kill('SIGTERM');
    const [code, signal] = await exited;
    assert.equal(signal, null);
    assert.equal(code, 0);
}
async function run() {
    api.listen(0, '127.0.0.1');
    await once(api, 'listening');
    const env = {
        ...process.env, mode: 'test', postgres_sslmode: 'disable', minUserIDLength: mode === 'privateNames' ? '30' : '0',
        redisRateLimit: 'false', bilibiliApiURL: `http://127.0.0.1:${api.address().port}`, userCounterURL: '', mirror_enabled: 'false',
    };
    if (mode === 'extra') {
        execFileSync(binary, args, { env: { ...env, mode: 'init-db-and-exit' }, timeout: 20000 });
        await start(env);
        const index = readFileSync('web/dist/index.html', 'utf8');
        for (const path of ['/', '/rank', '/community', '/install']) {
            const res = await fetch(client.defaults.baseURL + path, { redirect: 'error' });
            assert.equal(res.status, 200);
            assert.equal(await res.text(), index);
        }
        const asset = index.match(/src="(\/assets\/[^"?]+\.js)"/)[1];
        const js = await fetch(client.defaults.baseURL + asset);
        assert.equal(js.status, 200);
        assert.match(js.headers.get('content-type'), /javascript/);
        await js.arrayBuffer();
        for (const path of ['/config.json', '/config.json5']) {
            assert.equal((await fetch(client.defaults.baseURL + path)).status, 404);
        }
        await stop();
    }
    await start(env);
    await initDb();
    const mocha = new Mocha({ reporter: 'dot', timeout: 5000 });
    for (const name of suites[mode].split(/\s+/)) mocha.addFile(resolve(`test/cases/${name}.ts`));
    // Leave direct Express calls, JS-only stubs and Node Redis-key assertions to npm test.
    if (mode === 'extra') {
        mocha.grep(/database query fails|deleting the lock fails|four-character|hash prefix contains invalid characters|accept a hash prefix at the|PostgreSQL request limit|PostgreSQL reaches/).invert();
    }
    await mocha.loadFilesAsync();
    return new Promise(resolve => mocha.run(resolve));
}
run().then(n => process.exitCode = n ? 1 : 0).finally(async () => {
    try { await stop(); } finally {
        api.close();
        await Promise.allSettled([db.close(), privateDB.close(), require('../src/service/redis/redis').default.quit()]);
    }
}).catch(e => { console.error(e); process.exitCode = 1; });
