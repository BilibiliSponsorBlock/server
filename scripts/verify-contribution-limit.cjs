// Isolated integration check of the real shared limiter, not the mocked test middleware.
process.env.npm_lifecycle_script=require('../package.json').scripts.test;
require('ts-node/register');
const assert=require('assert'),fs=require('fs');
const {config}=require('../src/config');config.mode='production';config.redis.enabled=true;config.redis.database=3;
config.redis.socket={host:'127.0.0.1',port:56440};
const {connectionPromise}=require('../src/service/redis/redis');const redis=require('../src/service/redis/redis').default;
const {rateLimitMiddleware}=require('../src/middleware/requestRateLimit');
const {setContributionCacheHeaders}=require('../src/service/cloudflareCache');
(async()=>{
 await connectionPromise;
 const app=require('express')();
 app.get('/',(_req,res,next)=>{setContributionCacheHeaders(res);next();},rateLimitMiddleware({windowMs:60000,max:1,statusCode:429,message:'limited',passOnStoreError:true},undefined,`rl:contribution-review:${process.pid}:`),(_req,res)=>res.json({ok:true}));
 const server=app.listen(58046,'127.0.0.1');await new Promise(resolve=>server.on('listening',resolve));
 const get=ip=>fetch('http://127.0.0.1:58046/',{headers:{'X-Forwarded-For':ip}});
 const first=await get('203.0.113.1'),other=await get('203.0.113.2'),limited=await get('203.0.113.1');
 assert.equal(first.status,200);assert.equal(other.status,200);assert.equal(limited.status,429);
 assert.equal(limited.headers.get('cloudflare-cdn-cache-control'),'no-store');
 const original=redis.sendCommand;redis.sendCommand=()=>Promise.reject(new Error('controlled test store outage'));
 const degraded=await get('203.0.113.3');redis.sendCommand=original;assert.equal(degraded.status,200);
 const result={forwardedClientsIndependent:true,rateLimitStatus:limited.status,rateLimitNoStore:true,storeFailureAllowsBoundedRead:degraded.status===200};
 fs.writeFileSync('working/contributions/limiter-verification.json',JSON.stringify(result,null,2));console.log(JSON.stringify(result));
 await new Promise(resolve=>server.close(resolve));await redis.quit();process.exit(0);
})().catch(e=>{console.error(e);process.exit(1)});
