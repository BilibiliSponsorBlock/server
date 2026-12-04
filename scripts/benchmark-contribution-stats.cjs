// Isolated local benchmark. Never accepts a production host or database name.
process.env.npm_lifecycle_script = require('../package.json').scripts.test;
require('ts-node/register');
const fs = require('fs');
const {performance} = require('perf_hooks');
const {config} = require('../src/config');
Object.assign(config, {port:58044,mode:'production',readOnly:false,userCounterURL:null,webhooks:[]});
Object.assign(config.postgres,{enabled:true,host:'127.0.0.1',port:55440,user:'contributions',password:'local-contributions-only',db:'bsb_test_contribution_benchmark',max:10});
config.postgresReadOnly={enabled:false};config.redis.enabled=true;config.redis.database=1;
config.redis.socket={host:'127.0.0.1',port:56440};config.redis.clientCacheSize=0;
config.crons={enabled:false};config.cidReplacement.enabled=false;
const now=Date.now(),day=86400000,today=new Date(now+28800000).toISOString().slice(0,10);
config.contributionStats={enabled:true,collectionStartedAt:new Date(now-91*day).toISOString()};
const {initDb,db,privateDB}=require('../src/databases/databases');
const redis=require('../src/service/redis/redis').default;
const {connectionPromise}=require('../src/service/redis/redis');
(async()=>{
 await initDb();await connectionPromise;
 if (!process.argv.includes('--reuse')) {
 await db.prepare('run','TRUNCATE public."sponsorTimes", private.segment_daily_stats');
 console.log('Seeding 450000 segments / about 100000 background users');
 await db.prepare('run',`INSERT INTO public."sponsorTimes"
 ("videoID","cid","startTime","endTime","UUID","userID","timeSubmitted","category","actionType","service","hashedVideoID","votes","locked","views","videoDuration","shadowHidden","hidden")
 SELECT 'BV1xx411c7mD','1',0,30,lpad(i::text,64,'0'),
 CASE WHEN i<=25000 THEN repeat('a',64) WHEN i<=25095 THEN repeat('b',64) WHEN i<=25097 THEN repeat('c',64) ELSE md5((i%100000)::text)||md5((i%100000)::text) END,
 ?-(i%365)*86400000::bigint,'sponsor','skip','YouTube',repeat('0',64),1,0,0,100,0,0 FROM generate_series(1,450000) i`,[now]);
 console.log('Seeding 90 days for every active heavy-user segment (2.25 million heavy rows)');
 await db.prepare('run',`INSERT INTO private.segment_daily_stats
 SELECT (?::date - d),'YouTube',s."UUID",s."userID",'sponsor','skip',10,300000,?
 FROM public."sponsorTimes" s CROSS JOIN generate_series(0,89) d WHERE s."userID" IN (repeat('a',64),repeat('b',64),repeat('c',64))`,[today,now]);
 await db.prepare('run',`INSERT INTO private.segment_daily_stats
 SELECT (?::date - (row_number() OVER ()%90)::integer),'YouTube',s."UUID",s."userID",'sponsor','skip',1,30000,?
 FROM public."sponsorTimes" s WHERE s."userID" NOT IN (repeat('a',64),repeat('b',64),repeat('c',64))`,[today,now]);
 await db.prepare('run','ANALYZE public."sponsorTimes"; ANALYZE private.segment_daily_stats');
 }
 await redis.delPattern('contributions.stats.v4.*');
 global.HEADCOMMIT='contribution-local-benchmark';
 const server=require('../src/app').createServer(()=>{});
 await new Promise(resolve=>server.listening?resolve():server.on('listening',resolve));
 let sequence=0;
 const request=async id=>{const start=performance.now();const r=await fetch(`http://127.0.0.1:58044/api/contributionStats?publicUserID=${id}&year=${today.slice(0,4)}`,{headers:{'X-Forwarded-For':`198.51.100.${sequence++%200+1}`}});const body=await r.text();return {ms:Math.round((performance.now()-start)*100)/100,status:r.status,bytes:body.length};};
 const out={fixture:{segments:450000,heavySegments:25000,days:90,localOnly:true},cold:{},warm:{},concurrent:[],size:[]};
 for(const [label,char] of [['light','c'],['p99','b'],['heavy','a']]){out.cold[label]=await request(char.repeat(64));console.log(label,out.cold[label]);}
 if(out.cold.heavy.status===200){const runs=[];for(let i=0;i<15;i++)runs.push(await request('a'.repeat(64)));runs.sort((a,b)=>a.ms-b.ms);out.warm={requests:15,medianMs:runs[7].ms,p95Ms:runs[14].ms,errors:runs.filter(r=>r.status!==200).length};}
 await redis.delPattern('contributions.stats.v4.*');
 out.concurrent=await Promise.all(['a','a','b','b','c','c'].map(c=>request(c.repeat(64))));
 const load=[];const inFlight=[];const loadStart=performance.now();
 for(let i=0;i<1500;i++){
  const due=loadStart+i*40;await new Promise(resolve=>setTimeout(resolve,Math.max(0,due-performance.now())));
  const id=i%20===0?'a'.repeat(64):require('crypto').createHash('md5').update(String(i%1000)).digest('hex').repeat(2);
  inFlight.push(request(id).then(result=>load.push(result)));
 }
 await Promise.all(inFlight);load.sort((a,b)=>a.ms-b.ms);
 out.sustained={targetRps:25,requests:load.length,seconds:(performance.now()-loadStart)/1000,p50Ms:load[Math.floor(load.length*.5)].ms,p95Ms:load[Math.floor(load.length*.95)].ms,p99Ms:load[Math.floor(load.length*.99)].ms,errors:load.filter(r=>r.status!==200).length};
 out.size=await db.prepare('all',`SELECT count(*) AS rows,pg_total_relation_size('private.segment_daily_stats') AS bytes FROM private.segment_daily_stats`);
 fs.mkdirSync('working/contributions',{recursive:true});fs.writeFileSync('working/contributions/benchmark.json',JSON.stringify(out,null,2));console.log(JSON.stringify(out));
 await new Promise(resolve=>server.close(resolve));await db.close();await privateDB.close();await redis.quit();process.exit(0);
})().catch(e=>{console.error(e.message);process.exit(1)});
