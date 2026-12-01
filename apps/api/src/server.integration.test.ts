import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";

const enabled = process.env.RUN_INTEGRATION_TESTS === "1";
describe.skipIf(!enabled)(
  "MailQueue API, transactional outbox and Redis coordination integration",
  () => {
    let app: any,
      server: any,
      prisma: any,
      queue: any,
      redis: any,
      dispatchOutbox: any,
      shutdownServer: any,
      baseUrl = "";
    beforeAll(async () => {
      process.env.DATABASE_URL ??=
        "postgresql://scheduler:scheduler@localhost:5432/reachinbox?schema=public";
      process.env.REDIS_URL = "redis://localhost:6379/15";
      process.env.SESSION_SECRET ??=
        "integration-session-secret-minimum-32-characters";
      process.env.TOKEN_ENCRYPTION_KEY ??=
        "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
      const api = await import("./server.js");
      const storage = await import("./store.js");
      const jobs = await import("./queue.js");
      app = api.createServer();
      prisma = storage.prisma;
      queue = jobs.queue;
      redis = jobs.redis;
      dispatchOutbox = jobs.dispatchOutbox;
      shutdownServer = api.shutdownServer;
      await redis.flushdb();
      await new Promise<void>((resolve) => {
        server = app.listen(0, resolve);
      });
      const address = server.address();
      baseUrl = `http://127.0.0.1:${address.port}`;
    }, 30000);
    afterAll(async () => {
      if (redis) await redis.flushdb();
      if (server)
        await new Promise<void>((resolve) => server.close(() => resolve()));
      if (shutdownServer) await shutdownServer();
    }, 30000);
    it("serves health and rejects private API access without a session", async () => {
      const health = await fetch(`${baseUrl}/health`, {
        headers: { origin: "http://localhost:5174" },
      });
      expect(health.status).toBe(200);
      expect(health.headers.get("access-control-allow-origin")).toBe(
        "http://localhost:5174",
      );
      expect(await health.json()).toEqual({ ok: true });
      const privateResponse = await fetch(`${baseUrl}/api/me`);
      expect(privateResponse.status).toBe(401);
    });
    it("publishes an outbox row as a deterministic delayed job", async () => {
      const marker = randomUUID();
      const user = await prisma.user.create({
        data: {
          googleId: `integration-${marker}`,
          email: `${marker}@example.test`,
          name: "Integration",
        },
      });
      try {
        const sender = await prisma.sender.create({
          data: {
            userId: user.id,
            email: `sender-${marker}@example.test`,
            hourlyLimit: 5,
          },
        });
        const emailId = randomUUID();
        const scheduledAt = new Date(Date.now() + 10 * 60 * 1000);
        await prisma.email.create({
          data: {
            id: emailId,
            userId: user.id,
            senderId: sender.id,
            recipient: `to-${marker}@example.test`,
            subject: "outbox integration",
            body: "test",
            scheduledAt,
            outbox: {
              create: { id: `email-${emailId}`, availableAt: scheduledAt },
            },
          },
        });
        await dispatchOutbox();
        const job = await queue.getJob(`email-${emailId}`);
        expect(job).toBeTruthy();
        expect(job?.data.emailId).toBe(emailId);
        expect(job?.delay).toBeGreaterThan(0);
        await job?.remove();
      } finally {
        await prisma.user.delete({ where: { id: user.id } });
      }
    });
    it("recovers an add-before-publishedAt crash without creating another BullMQ job", async () => {
      const marker = randomUUID(),
        emailId = randomUUID(),
        jobId = `email-${emailId}`;
      const user = await prisma.user.create({
        data: {
          googleId: `integration-${marker}`,
          email: `${marker}@example.test`,
          name: "Integration",
        },
      });
      try {
        const sender = await prisma.sender.create({
          data: { userId: user.id, email: `sender-${marker}@example.test` },
        });
        const scheduledAt = new Date(Date.now() + 10 * 60 * 1000);
        await prisma.email.create({
          data: {
            id: emailId,
            userId: user.id,
            senderId: sender.id,
            recipient: `to-${marker}@example.test`,
            subject: "recovery",
            body: "test",
            scheduledAt,
            outbox: { create: { id: jobId, availableAt: scheduledAt } },
          },
        });
        await queue.add("send", { emailId }, { jobId, delay: 600000 });
        await dispatchOutbox();
        const jobs = await queue.getJobs(["delayed", "waiting", "active"]);
        expect(jobs.filter((job: any) => job.id === jobId)).toHaveLength(1);
        expect(
          await prisma.outbox.findUnique({ where: { id: jobId } }),
        ).toMatchObject({ publishedAt: expect.any(Date) });
        await queue.getJob(jobId).then((job: any) => job?.remove());
      } finally {
        await prisma.user.delete({ where: { id: user.id } });
      }
    });
    it("enforces quota and global spacing atomically under concurrent workers", async () => {
      const { reserveSendSlot } = await import("./queue.js");
      const senderId = `limit-${randomUUID()}`;
      const quota = await Promise.all(
        Array.from({ length: 24 }, (_, i) =>
          reserveSendSlot(senderId, `quota-${i}`, 5, 0),
        ),
      );
      expect(quota.filter((x) => x.ok)).toHaveLength(5);
      expect(quota.filter((x) => x.quotaExceeded)).toHaveLength(19);
      await redis.del("global:last-send");
      const spacing = await Promise.all(
        Array.from({ length: 12 }, (_, i) =>
          reserveSendSlot(`spacing-${i}`, `spacing-mail-${i}`, 100, 60000),
        ),
      );
      expect(spacing.filter((x) => x.ok)).toHaveLength(1);
      expect(spacing.filter((x) => !x.ok && !x.quotaExceeded)).toHaveLength(11);
    });
    it("does not consume sender quota twice when the same email retries", async () => {
      const { reserveSendSlot } = await import("./queue.js");
      const senderId = `retry-${randomUUID()}`;
      expect((await reserveSendSlot(senderId, "same-email", 1, 0)).ok).toBe(
        true,
      );
      expect((await reserveSendSlot(senderId, "same-email", 1, 0)).ok).toBe(
        true,
      );
      const next = await reserveSendSlot(senderId, "different-email", 1, 0);
      expect(next.ok).toBe(false);
      expect(next.quotaExceeded).toBe(true);
    });
    it("moves a deferred BullMQ job to delayed without a missing-lock failure", async () => {
      const { Queue, Worker } = await import("bullmq");
      const { deferJob } = await import("./queue.js");
      const name = `defer-regression-${randomUUID()}`,
        testQueue = new Queue(name, { connection: redis }),
        worker = new Worker(name, async (job) => deferJob(job, 60000), {
          connection: redis,
        });
      const errors: Error[] = [];
      worker.on("error", (e) => errors.push(e));
      try {
        await worker.waitUntilReady();
        const job = await testQueue.add("defer", {});
        await new Promise((resolve) => setTimeout(resolve, 150));
        expect(await job.getState()).toBe("delayed");
        expect(errors).toHaveLength(0);
        await job.remove();
      } finally {
        await worker.close();
        await testQueue.close();
      }
    });
  },
);
