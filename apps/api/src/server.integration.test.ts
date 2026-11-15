import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import {randomUUID} from 'node:crypto';

const enabled=process.env.RUN_INTEGRATION_TESTS==='1';
describe.skipIf(!enabled)('API and transactional outbox integration',()=>{
 let app:any,server:any,prisma:any,queue:any,dispatchOutbox:any,shutdownServer:any,baseUrl='';
 beforeAll(async()=>{
  process.env.DATABASE_URL??='postgresql://scheduler:scheduler@localhost:5432/reachinbox?schema=public';
  process.env.SESSION_SECRET??='integration-session-secret-minimum-32-characters';
  process.env.TOKEN_ENCRYPTION_KEY??='0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  const api=await import('./server.js');const storage=await import('./store.js');const jobs=await import('./queue.js');
  app=api.createServer();prisma=storage.prisma;queue=jobs.queue;dispatchOutbox=jobs.dispatchOutbox;shutdownServer=api.shutdownServer;
  await new Promise<void>(resolve=>{server=app.listen(0,resolve)});const address=server.address();baseUrl=`http://127.0.0.1:${address.port}`;
 },30000);
 afterAll(async()=>{if(server)await new Promise<void>(resolve=>server.close(()=>resolve()));if(shutdownServer)await shutdownServer();},30000);
 it('serves health and rejects private API access without a session',async()=>{const health=await fetch(`${baseUrl}/health`);expect(health.status).toBe(200);expect(await health.json()).toEqual({ok:true});const privateResponse=await fetch(`${baseUrl}/api/me`);expect(privateResponse.status).toBe(401);});
 it('publishes a transactionally stored outbox row as a deterministic delayed job',async()=>{const marker=randomUUID();const user=await prisma.user.create({data:{googleId:`integration-${marker}`,email:`${marker}@example.test`,name:'Integration'}});try{const sender=await prisma.sender.create({data:{userId:user.id,email:`sender-${marker}@example.test`,hourlyLimit:5}});const emailId=randomUUID();const scheduledAt=new Date(Date.now()+10*60*1000);await prisma.email.create({data:{id:emailId,userId:user.id,senderId:sender.id,recipient:`to-${marker}@example.test`,subject:'outbox integration',body:'test',scheduledAt,outbox:{create:{id:`email-${emailId}`,availableAt:scheduledAt}}}});await dispatchOutbox();const job=await queue.getJob(`email-${emailId}`);expect(job).toBeTruthy();expect(job?.data.emailId).toBe(emailId);expect(job?.delay).toBeGreaterThan(0);await job?.remove();}finally{await prisma.user.delete({where:{id:user.id}});}});
});
