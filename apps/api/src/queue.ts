import { Redis } from 'ioredis';
import { Queue, Worker, type Job } from 'bullmq';
import { env } from './config.js';
import { prisma } from './store.js';
import { sendEmail } from './smtp.js';
import {unseal} from './secure.js';
import {indexEmail} from './search.js';
export const redis=new Redis(env.REDIS_URL,{maxRetriesPerRequest:null});
export const queue=new Queue('outbound-email',{connection:redis,defaultJobOptions:{attempts:env.QUEUE_ATTEMPTS,backoff:{type:'exponential',delay:env.QUEUE_BACKOFF_MS},removeOnComplete:1000,removeOnFail:5000}});
// Outbox dispatch is triggered by an interval only for recovery; delivery timing is the BullMQ delayed job.
let dispatching=false;
export async function dispatchOutbox(){if(dispatching)return;dispatching=true;try{
 const entries=await prisma.outbox.findMany({where:{publishedAt:null},orderBy:[{availableAt:'asc'},{createdAt:'asc'}],take:200,include:{email:true}});
 for(const entry of entries){await queue.add('send',{emailId:entry.emailId},{jobId:entry.id,delay:Math.max(0,entry.availableAt.getTime()-Date.now())});await prisma.outbox.updateMany({where:{id:entry.id,publishedAt:null},data:{publishedAt:new Date(),attempts:{increment:1}}});}
} finally{dispatching=false;}}
// Atomic sender quota and global minimum interval. A job defers itself without consuming retries.
const claimScript=`local t=redis.call('TIME'); local now=t[1]*1000+math.floor(t[2]/1000); local window=math.floor(now/3600000); local quota='sender:'..ARGV[1]..':hour:'..window; local consumed=quota..':emails'; local seen=redis.call('SISMEMBER',consumed,ARGV[4]); local count=tonumber(redis.call('GET',quota) or '0'); if not seen and count>=tonumber(ARGV[2]) then return {0,(window+1)*3600000-now,window,1} end; local last=tonumber(redis.call('GET','global:last-send') or '0'); local wait=tonumber(ARGV[3])-(now-last); if wait>0 then return {0,wait,window,0} end; if not seen then redis.call('INCR',quota); redis.call('SADD',consumed,ARGV[4]); redis.call('PEXPIRE',quota,7200000); redis.call('PEXPIRE',consumed,7200000) end; redis.call('SET','global:last-send',now); return {1,0,window,0}`;
export async function claimSend(senderId:string,emailId:string){const sender=await prisma.sender.findUnique({where:{id:senderId},include:{user:true}});if(!sender)return {ok:false,waitMs:30000};const r=await redis.eval(claimScript,0,senderId,String(sender.hourlyLimit??env.SENDER_HOURLY_LIMIT),String(env.MIN_SEND_INTERVAL_MS),emailId) as number[];if(r[3]===1&&r[2]!==undefined&&sender.user.slackToken&&sender.user.slackUserId){const key=`alert:${senderId}:${r[2]}`;if(await redis.set(key,'1','EX',7200,'NX'))void notifySlack(sender.user.slackToken,sender.user.slackUserId,sender.email).catch(e=>console.error('Slack notification failed',e instanceof Error?e.message:'unknown'));}return {ok:r[0]===1,waitMs:Number(r[1])};}
async function notifySlack(encryptedToken:string,userId:string,sender:string){const token=unseal(encryptedToken);const headers={authorization:`Bearer ${token}`,'content-type':'application/json; charset=utf-8'};let response=await fetch('https://slack.com/api/conversations.open',{method:'POST',headers,body:JSON.stringify({users:userId})});let data=await response.json() as any;if(!data.ok)throw new Error('Slack conversation could not be opened');response=await fetch('https://slack.com/api/chat.postMessage',{method:'POST',headers,body:JSON.stringify({channel:data.channel.id,text:`Sender ${sender} has reached the hourly email limit. Queued emails will resume in the next sending window.`})});data=await response.json() as any;if(!data.ok)throw new Error('Slack notification was rejected');}
export async function startWorker(){
 const worker=new Worker('outbound-email',async(job:Job<{emailId:string}>)=>{
  const email=await prisma.email.findUnique({where:{id:job.data.emailId},include:{sender:true,user:true}});if(!email||email.status==='SENT')return;
  const claim=await claimSend(email.senderId,email.id);if(!claim.ok){await job.moveToDelayed(Date.now()+Math.max(1000,claim.waitMs),job.token);throw Worker.RateLimitError();}
  await prisma.email.updateMany({where:{id:email.id,status:'SCHEDULED'},data:{status:'PROCESSING',error:null}});
  try{const info=await sendEmail(email.sender.email,email.sender.name??undefined,email.recipient,email.subject,email.body);const sentAt=new Date();await prisma.email.update({where:{id:email.id},data:{status:'SENT',sentAt,messageId:info.messageId,previewUrl:info.previewUrl||null}});await indexEmail({...email,status:'SENT',sentAt});}
  catch(err){const error=err instanceof Error?err.message:'SMTP send failed';await prisma.email.update({where:{id:email.id},data:{status:'FAILED',error}});await indexEmail({...email,status:'FAILED'});throw err;}
 },{connection:redis,concurrency:env.WORKER_CONCURRENCY,limiter:{max:100000,duration:3600000}});
 return worker;
}
let activeWorker:Worker|undefined;
export async function runWorker(){activeWorker=await startWorker();return activeWorker;}
export async function shutdownQueue(){if(activeWorker)await activeWorker.close();await queue.close();await redis.quit();}
