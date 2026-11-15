import { Redis } from "ioredis";
import { DelayedError, Queue, Worker, type Job } from "bullmq";
import { env } from "./config.js";
import { prisma } from "./store.js";
import { sendEmail } from "./smtp.js";
import { unseal } from "./secure.js";
import { indexEmail } from "./search.js";
import {
  createEmailDeliveryProcessor,
  type DeliveryEmail,
} from "./delivery.js";
import { notifyRateLimitOnce } from "./slack-notifications.js";
export const redis = new Redis(env.REDIS_URL, { maxRetriesPerRequest: null });
export const queue = new Queue("outbound-email", {
  connection: redis,
  defaultJobOptions: {
    attempts: env.QUEUE_ATTEMPTS,
    backoff: { type: "exponential", delay: env.QUEUE_BACKOFF_MS },
    removeOnComplete: 1000,
    removeOnFail: 5000,
  },
});
// Outbox dispatch is triggered by an interval only for recovery; delivery timing is the BullMQ delayed job.
let dispatching = false;
export async function dispatchOutbox() {
  if (dispatching) return;
  dispatching = true;
  try {
    const entries = await prisma.outbox.findMany({
      where: { publishedAt: null },
      orderBy: [{ availableAt: "asc" }, { createdAt: "asc" }],
      take: 200,
      include: { email: true },
    });
    for (const entry of entries) {
      await queue.add(
        "send",
        { emailId: entry.emailId },
        {
          jobId: entry.id,
          delay: Math.max(0, entry.availableAt.getTime() - Date.now()),
        },
      );
      await prisma.outbox.updateMany({
        where: { id: entry.id, publishedAt: null },
        data: { publishedAt: new Date(), attempts: { increment: 1 } },
      });
    }
  } finally {
    dispatching = false;
  }
}
// BullMQ treats DelayedError as a successful move already performed by moveToDelayed.
// RateLimitError instead asks BullMQ to move the active job back to wait and loses its lock here.
export async function deferJob(job: Job, waitMs: number): Promise<never> {
  await job.moveToDelayed(Date.now() + Math.max(1000, waitMs), job.token);
  throw new DelayedError();
}
// Atomic sender quota and global minimum interval. A job defers itself without consuming retries.
const claimScript = `local t=redis.call('TIME'); local now=t[1]*1000+math.floor(t[2]/1000); local window=math.floor(now/3600000); local quota='sender:'..ARGV[1]..':hour:'..window; local consumed=quota..':emails'; local seen=redis.call('SISMEMBER',consumed,ARGV[4]); local count=tonumber(redis.call('GET',quota) or '0'); if seen==0 and count>=tonumber(ARGV[2]) then return {0,(window+1)*3600000-now,window,1} end; local last=tonumber(redis.call('GET','global:last-send') or '0'); local wait=tonumber(ARGV[3])-(now-last); if wait>0 then return {0,wait,window,0} end; if seen==0 then redis.call('INCR',quota); redis.call('SADD',consumed,ARGV[4]); redis.call('PEXPIRE',quota,7200000); redis.call('PEXPIRE',consumed,7200000) end; redis.call('SET','global:last-send',now); return {1,0,window,0}`;
export async function reserveSendSlot(
  senderId: string,
  emailId: string,
  hourlyLimit: number,
  minIntervalMs: number,
) {
  const r = (await redis.eval(
    claimScript,
    0,
    senderId,
    String(hourlyLimit),
    String(minIntervalMs),
    emailId,
  )) as number[];
  return {
    ok: r[0] === 1,
    waitMs: Number(r[1]),
    window: Number(r[2]),
    quotaExceeded: r[3] === 1,
  };
}
export async function claimSend(senderId: string, emailId: string) {
  const sender = await prisma.sender.findUnique({
    where: { id: senderId },
    include: { user: true },
  });
  if (!sender) return { ok: false, waitMs: 30000 };
  const r = await reserveSendSlot(
    senderId,
    emailId,
    sender.hourlyLimit ?? env.SENDER_HOURLY_LIMIT,
    env.MIN_SEND_INTERVAL_MS,
  );
  if (r.quotaExceeded && sender.user.slackToken && sender.user.slackUserId) {
    void notifyRateLimitOnce(redis, {
      senderId,
      window: r.window,
      token: unseal(sender.user.slackToken),
      userId: sender.user.slackUserId,
      senderEmail: sender.email,
    }).catch((e) =>
      console.error(
        "Slack notification failed",
        e instanceof Error ? e.message : "unknown",
      ),
    );
  }
  return r;
}
export async function startWorker() {
  const processDelivery = createEmailDeliveryProcessor({
    find: async (id) =>
      (await prisma.email.findUnique({
        where: { id },
        include: { sender: true },
      })) as DeliveryEmail | null,
    reserve: claimSend,
    acquire: async (id) =>
      (
        await prisma.email.updateMany({
          where: { id, status: { in: ["SCHEDULED", "FAILED"] } },
          data: { status: "PROCESSING", error: null },
        })
      ).count === 1,
    markUnknown: async (id) => {
      await prisma.email.updateMany({
        where: { id, status: "PROCESSING" },
        data: {
          status: "UNKNOWN",
          error: "SMTP outcome is ambiguous; automatic resend suppressed",
        },
      });
    },
    markFailed: async (id, error) => {
      await prisma.email.updateMany({
        where: { id, status: "PROCESSING" },
        data: { status: "FAILED", error },
      });
    },
    markSent: async (email, result, sentAt) => {
      await prisma.email.update({
        where: { id: email.id },
        data: {
          status: "SENT",
          sentAt,
          messageId: result.messageId,
          previewUrl: result.previewUrl || null,
          error: null,
        },
      });
    },
    send: async (email) =>
      sendEmail(
        email.sender.email,
        email.sender.name ?? undefined,
        email.recipient,
        email.subject,
        email.body,
      ),
    index: async (email, status, sentAt) =>
      indexEmail({ ...email, status, sentAt: sentAt ?? email.sentAt }),
  });
  const worker = new Worker(
    "outbound-email",
    async (job: Job<{ emailId: string }>) => {
      const result = await processDelivery(job.data.emailId);
      if (result.kind === "deferred")
        await deferJob(job, result.waitMs ?? 1000);
    },
    { connection: redis, concurrency: env.WORKER_CONCURRENCY },
  );
  worker.on("failed", (job) => {
    if (job && job.attemptsMade >= env.QUEUE_ATTEMPTS)
      void prisma.email
        .updateMany({
          where: { id: job.data.emailId, status: "PROCESSING" },
          data: {
            status: "UNKNOWN",
            error:
              "Worker exhausted retries while delivery state was unresolved",
          },
        })
        .catch(() => {});
  });
  return worker;
}
let activeWorker: Worker | undefined;
export async function runWorker() {
  activeWorker = await startWorker();
  return activeWorker;
}
export async function shutdownQueue() {
  if (activeWorker) await activeWorker.close();
  await queue.close();
  await redis.quit();
}
