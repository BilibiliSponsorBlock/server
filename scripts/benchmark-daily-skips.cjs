/* Local-only HTTP comparison of the original write path and daily collection.
 * Build first with npm run tsc. Use an isolated PostgreSQL container; never production.
 * BENCH_QUICK=1 runs 20 requests per concurrent client and a ten-second fixed-rate pair.
 * BENCH_PG_PORT defaults to 55436. Outputs JSON under working/load-review.
 */
const fs = require('node:fs');
const os = require('node:os');
const http = require('node:http');
const assert = require('node:assert/strict');
const {performance} = require('node:perf_hooks');
const {Pool} = require('pg');
process.env.TEST_POSTGRES = 'true';
const {config} = require('../dist/src/config');
const dbName = `bsb_test_daily_bench_${Date.now()}`;
const port = Number(process.env.BENCH_PG_PORT || 55436);
Object.assign(config.postgres, {enabled:true, host:'127.0.0.1',port,user:'ci_db_user',password:'ci_db_pass',db:dbName,max:10});
config.postgresReadOnly.enabled = false;
config.redis.enabled = false;
const {db,privateDB,initDb} = require('../dist/src/databases/databases');
const {viewedVideoSponsorTime} = require('../dist/src/routes/viewedVideoSponsorTime');
const {viewBuffer} = require('../dist/src/service/segment/segmentDailyStats');
const express = require('express');
const records = [];
const out = 'working/load-review';
fs.mkdirSync(out,{recursive:true});
const segmentCount = 450000;
const quick = process.env.BENCH_QUICK === '1';
const requests = Number(process.env.BENCH_REQUESTS || 2000);
const repetitions = Number(process.env.BENCH_REPETITIONS || 3);
let server,agent,sql;
const uuid = n => require('node:crypto').createHash('md5').update(`seg${n}`).digest('hex').repeat(2);
const summary = {date:new Date().toISOString(),node:process.version,cpu:os.cpus()[0].model,hostCpus:os.cpus().length,
 hostMemoryBytes:os.totalmem(),database:dbName,poolSize:10,segmentCount,historyRows:600000,requestsPerCase:requests,repetitions,
 method:'Loopback HTTP, compiled real daily handler vs original UPDATE via the real adapter. Express JSON + keepalive; excludes proxy, auth and unrelated app middleware. Same-process load generator; closed-loop fixed concurrency.',records};
const percentile=(a,p)=>a[Math.min(a.length-1,Math.ceil(a.length*p)-1)];
async function send(route,id) {
 const begin=performance.now();
 return new Promise(resolve=>{
  const body=JSON.stringify({UUID:id});
  const req=http.request({hostname:'127.0.0.1',port:server.address().port,path:`/${route}`,method:'POST',agent,
   headers:{'content-type':'application/json','content-length':Buffer.byteLength(body)}},res=>{
   res.resume();res.on('end',()=>resolve({ms:performance.now()-begin,ok:res.statusCode===200,status:res.statusCode}));
  });
  req.setTimeout(10000,()=>req.destroy(new Error('request timeout')));
  req.on('error',e=>resolve({ms:performance.now()-begin,ok:false,error:e.message}));req.end(body);
 });
}
async function snapshot(ids) {
 const v=await sql.query('SELECT "UUID" AS id, views FROM public."sponsorTimes" WHERE "UUID"=ANY($1)',[ids]);
 const d=await sql.query('SELECT segment_uuid AS id, SUM(skip_count) AS skips, SUM(saved_ms) AS saved FROM private.segment_daily_stats WHERE stat_date=$1 AND segment_uuid=ANY($2) GROUP BY segment_uuid',[summary.day,ids]);
 return {v:new Map(v.rows.map(r=>[r.id,Number(r.views)])),d:new Map(d.rows.map(r=>[r.id,[Number(r.skips),Number(r.saved)]]))};
}
async function run(mode,shape,concurrency,rep,count=requests,warmup=false,offeredRps=0) {
 const ids=Array.from({length:shape==='hot'?1:1000},(_,i)=>uuid(i+1));
 config.statistics.batchWriteEnabled = mode==='daily';
 const batchesBefore=viewBuffer.stats.batches;
 const cpuBefore=process.cpuUsage();
 const before=await snapshot(ids);
 const walBefore=(await sql.query('SELECT pg_current_wal_insert_lsn() AS lsn')).rows[0].lsn;
 const expected=new Map(),times=[],errors=[];let next=0;
 const begin=performance.now();
 await Promise.all(Array.from({length:concurrency},async()=>{
  while(true){const i=next++;if(i>=count)break;const id=ids[i%ids.length];
   const due=begin+i*1000/(offeredRps||1);
   if(offeredRps){const wait=due-performance.now();if(wait>0)await new Promise(r=>setTimeout(r,wait));}
   const late=offeredRps?Math.max(0,performance.now()-due):0;
   const r=await send(mode,id);times.push(r.ms+late);
   if(r.ok)expected.set(id,(expected.get(id)||0)+1);else errors.push(r);
  }
 }));
 const seconds=(performance.now()-begin)/1000;
 const walBytes=Number((await sql.query('SELECT pg_wal_lsn_diff(pg_current_wal_insert_lsn(),$1) AS bytes',[walBefore])).rows[0].bytes);
 const after=await snapshot(ids);let mismatches=0;
 for(const id of ids){const n=expected.get(id)||0;const b=before.d.get(id)||[0,0],a=after.d.get(id)||[0,0];
  if(after.v.get(id)-before.v.get(id)!==n || a[0]-b[0] !== (mode!=='baseline'?n:0) || a[1]-b[1] !== (mode!=='baseline'?n*60000:0))mismatches++;
 }
 const row={mode,viewBatches:viewBuffer.stats.batches-batchesBefore,processCpuUs:process.cpuUsage(cpuBefore),shape,concurrency,offeredRps,rep,requests:count,seconds,rps:count/seconds,success:count-errors.length,errors:errors.length,
  p50:percentile(times.sort((a,b)=>a-b),.5),p95:percentile(times,.95),p99:percentile(times,.99),max:times[times.length-1],mismatches,walBytes,walBytesPerRequest:walBytes/count};
 if(!warmup){records.push(row);fs.writeFileSync(`${out}/results.json`,JSON.stringify(summary,null,2));console.log(JSON.stringify(row));}
 assert.equal(errors.length,0,'HTTP errors');assert.equal(mismatches,0,'per-segment count or saved-time mismatch');
}
async function main(){
 await initDb();
 sql=new Pool({...config.postgres,database:dbName,max:1});
 summary.pg=(await sql.query("SELECT version(),current_setting('fsync') AS fsync,current_setting('synchronous_commit') AS synchronous_commit,current_setting('shared_buffers') AS shared_buffers")).rows[0];
 console.log('Seeding isolated synthetic data...');
 await sql.query(`INSERT INTO public."sponsorTimes"
 ("videoID","cid","startTime","endTime","votes","locked","UUID","userID","timeSubmitted","views","category","actionType","service","videoDuration","shadowHidden","hidden","hashedVideoID")
 SELECT 'BVbench'||g,'1',10,70,1,0,md5('seg'||g)||md5('seg'||g),md5('user'||(g%50000))||md5('user'||(g%50000)),0,0,'sponsor','skip','YouTube',100,0,0,md5('video'||g)
 FROM generate_series(1,$1::int) AS g`,[segmentCount]);
 summary.day=(await sql.query("SELECT (now() AT TIME ZONE 'Asia/Shanghai')::date::text AS day")).rows[0].day;
 await sql.query(`INSERT INTO private.segment_daily_stats
 SELECT $1::date-d,'YouTube',md5('seg'||g)||md5('seg'||g),md5('user'||(g%50000))||md5('user'||(g%50000)),'sponsor','skip',1,60000,0
 FROM generate_series(1,30) d CROSS JOIN generate_series(1,20000) g`,[summary.day]);
 await sql.query('ANALYZE public."sponsorTimes"; ANALYZE private.segment_daily_stats');
 const app=express();app.use(express.json());
 app.post('/baseline',(req,res,next)=>db.prepare('run','UPDATE "sponsorTimes" SET views = views + 1 WHERE "UUID" = ?',[req.body.UUID]).then(()=>res.sendStatus(200),next));
 app.post(['/daily','/unbatched'],(req,res,next)=>viewedVideoSponsorTime(req,res).catch(next));
 app.use((err,req,res,next)=>res.status(500).send(String(err)));
 server=await new Promise(resolve=>{const s=app.listen(0,'127.0.0.1',()=>resolve(s));});
 agent=new http.Agent({keepAlive:true,maxSockets:100});
 await run('baseline','spread',10,0,500,true);await run('daily','spread',10,0,500,true);
 for(const shape of ['spread','hot'])for(const concurrency of [1,10,50,100])for(let rep=1;rep<=repetitions;rep++){
  for(const mode of rep%2?['baseline','unbatched','daily']:['daily','unbatched','baseline'])await run(mode,shape,concurrency,rep,quick?Math.min(requests,concurrency*20):requests);
 }
 for(const mode of ['unbatched','daily'])await run(mode,'hot',100,1,quick?1000:6000,false,100);
 summary.storage=(await sql.query(`SELECT schemaname,relname,n_live_tup,n_dead_tup,pg_table_size(relid) AS table_bytes,pg_indexes_size(relid) AS index_bytes FROM pg_stat_user_tables WHERE relname IN ('sponsorTimes','segment_daily_stats')`)).rows;
 summary.completedAt=new Date().toISOString();fs.writeFileSync(`${out}/results.json`,JSON.stringify(summary,null,2));
}
main().catch(e=>{console.error(e);process.exitCode=1;}).finally(async()=>{
 agent?.destroy();if(server)await new Promise(r=>server.close(r));await sql?.end();await db.close();await privateDB.close();
});
