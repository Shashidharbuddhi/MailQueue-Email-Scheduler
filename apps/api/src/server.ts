import "express-async-errors";
import express, {
  type Request,
  type Response,
  type NextFunction,
} from "express";
import session from "express-session";
import cors from "cors";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import passport from "passport";
import { Strategy as GoogleStrategy } from "passport-google-oauth20";
import { Queue } from "bullmq";
import { ExpressAdapter } from "@bull-board/express";
import { BullMQAdapter } from "@bull-board/api/bullMQAdapter";
import { createBullBoard } from "@bull-board/api";
import { prisma } from "./store.js";
import { env } from "./config.js";
import { dispatchOutbox, queue, runWorker, shutdownQueue } from "./queue.js";
import { indexEmail, elastic } from "./search.js";
import { randomUUID } from "node:crypto";
import { seal, unseal } from "./secure.js";
const webBase = () => env.WEB_URL;
let recoveryTimer: ReturnType<typeof setInterval> | undefined;
declare module "express-session" {
  interface SessionData {
    userId?: string;
    oauthState?: string;
  }
}
const auth = (req: Request, res: Response, nextFn: () => void) => {
  if (!req.session.userId)
    return res.status(401).json({ error: "Authentication required" });
  nextFn();
};
export function createServer() {
  const app = express();
  app.set("trust proxy", 1);
  app.use(
    helmet({ crossOriginOpenerPolicy: { policy: "same-origin-allow-popups" } }),
  );
  app.use(
    cors({
      origin: (origin, callback) => {
        const developmentOrigin =
          env.NODE_ENV !== "production" &&
          !!origin &&
          /^http:\/\/(localhost|127\.0\.0\.1):517[34]$/.test(origin);
        callback(null, !origin || origin === env.WEB_URL || developmentOrigin);
      },
      credentials: true,
    }),
  );
  app.use(express.json({ limit: "1mb" }));
  app.use(
    session({
      secret: env.SESSION_SECRET,
      resave: false,
      saveUninitialized: false,
      cookie: {
        httpOnly: true,
        sameSite: "lax",
        secure: env.NODE_ENV === "production",
        maxAge: 7 * 86400000,
      },
    }),
  );
  app.use(passport.initialize());
  app.use(passport.session());
  passport.serializeUser((u: any, done) => done(null, u.id));
  passport.deserializeUser((id: string, done) =>
    prisma.user
      .findUnique({ where: { id } })
      .then((u) => done(null, u))
      .catch(done),
  );
  if (env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET)
    passport.use(
      new GoogleStrategy(
        {
          clientID: env.GOOGLE_CLIENT_ID,
          clientSecret: env.GOOGLE_CLIENT_SECRET,
          callbackURL: env.GOOGLE_CALLBACK_URL,
          state: true,
        },
        async (_a, _r, profile, done) => {
          try {
            const email = profile.emails?.[0]?.value;
            if (!email)
              return done(new Error("Google account did not provide email"));
            const user = await prisma.user.upsert({
              where: { googleId: profile.id },
              create: {
                googleId: profile.id,
                email,
                name: profile.displayName || email,
                avatar: profile.photos?.[0]?.value,
              },
              update: {
                email,
                name: profile.displayName || email,
                avatar: profile.photos?.[0]?.value,
              },
            });
            done(null, user);
          } catch (e) {
            done(e as Error);
          }
        },
      ),
    );
  app.get("/health", (_q, r) => r.json({ ok: true }));
  app.get("/auth/google", (req: Request, res: Response, next: NextFunction) => {
    if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET)
      return res.status(503).json({ error: "Google OAuth is not configured" });
    return passport.authenticate("google", {
      scope: ["profile", "email"],
      prompt: "select_account",
    })(req, res, next);
  });
  app.get(
    "/auth/google/callback",
    passport.authenticate("google", {
      failureRedirect: `${webBase()}/?login=failed`,
    }),
    (req: Request, res: Response) => {
      req.session.userId = (req.user as any).id;
      res.redirect(webBase());
    },
  );
  app.post("/auth/logout", (req: Request, res: Response) =>
    req.session.destroy(() =>
      res.clearCookie("connect.sid").json({ ok: true }),
    ),
  );
  app.get("/api/me", auth, async (req: Request, res: Response) => {
    const user = await prisma.user.findUnique({
      where: { id: req.session.userId },
      select: { id: true, email: true, name: true, avatar: true },
    });
    res.json(user);
  });
  app.post("/api/senders", auth, async (req: Request, res: Response) => {
    const email = String(req.body.email ?? "").toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
      return res.status(400).json({ error: "Valid sender email required" });
    const sender = await prisma.sender.upsert({
      where: { userId_email: { userId: req.session.userId!, email } },
      create: { userId: req.session.userId!, email, name: req.body.name },
      update: { name: req.body.name },
    });
    res.status(201).json(sender);
  });
  app.get("/api/senders", auth, async (req: Request, res: Response) =>
    res.json(
      await prisma.sender.findMany({
        where: { userId: req.session.userId },
        orderBy: { createdAt: "asc" },
      }),
    ),
  );
  app.use("/api/emails", (req: Request, res: Response, next: NextFunction) => {
    if (req.method !== "POST") return next();
    if (!req.session.userId)
      return res.status(401).json({ error: "Authentication required" });
    const b = req.body as Record<string, unknown>;
    if (
      typeof b.senderId !== "string" ||
      typeof b.subject !== "string" ||
      typeof b.body !== "string" ||
      typeof b.startAt !== "string"
    )
      return res
        .status(400)
        .json({ error: "senderId, subject, body and startAt must be strings" });
    if (
      b.spacingMs !== undefined &&
      (!Number.isFinite(Number(b.spacingMs)) ||
        Number(b.spacingMs) < 0 ||
        Number(b.spacingMs) > 3600000)
    )
      return res
        .status(400)
        .json({ error: "spacingMs must be from 0 to 3600000" });
    next();
  });
  app.post(
    "/api/emails",
    auth,
    rateLimit({ windowMs: 60000, limit: 30 }),
    async (req: Request, res: Response) => {
      const {
        senderId,
        recipients,
        subject,
        body,
        startAt,
        spacingMs,
        hourlyLimit,
      } = req.body as {
        senderId: string;
        recipients: string[];
        subject: string;
        body: string;
        startAt: string;
        spacingMs?: number;
        hourlyLimit?: number;
      };
      if (
        !Array.isArray(recipients) ||
        !recipients.length ||
        recipients.length > 1000 ||
        !subject?.trim() ||
        !body?.trim() ||
        !startAt
      )
        return res.status(400).json({
          error:
            "senderId, recipients (1-1000), subject, body and startAt are required",
        });
      if (
        hourlyLimit !== undefined &&
        (!Number.isInteger(hourlyLimit) ||
          hourlyLimit < 1 ||
          hourlyLimit > 10000)
      )
        return res
          .status(400)
          .json({ error: "hourlyLimit must be an integer from 1 to 10000" });
      const valid = recipients.filter(
        (x) => typeof x === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(x),
      );
      if (!valid.length)
        return res.status(400).json({ error: "No valid recipient addresses" });
      const sender = await prisma.sender.findFirst({
        where: { id: senderId, userId: req.session.userId },
      });
      if (!sender) return res.status(404).json({ error: "Sender not found" });
      const start = new Date(startAt);
      if (Number.isNaN(+start) || start.getTime() < Date.now() - 60000)
        return res
          .status(400)
          .json({ error: "startAt must be a valid future date" });
      const step = Math.max(env.MIN_SEND_INTERVAL_MS, Number(spacingMs) || 0);
      const emails = await prisma.$transaction(async (tx) => {
        if (hourlyLimit !== undefined)
          await tx.sender.update({
            where: { id: senderId },
            data: { hourlyLimit },
          });
        const created = [];
        for (let i = 0; i < valid.length; i++) {
          const id = randomUUID();
          const scheduledAt = new Date(start.getTime() + i * step);
          const row = await tx.email.create({
            data: {
              id,
              userId: req.session.userId!,
              senderId,
              recipient: valid[i],
              subject,
              body,
              scheduledAt,
              outbox: {
                create: { id: `email-${id}`, availableAt: scheduledAt },
              },
            },
          });
          created.push(row);
        }
        return created;
      });
      await Promise.all(emails.map((e) => indexEmail({ ...e, body: e.body })));
      await dispatchOutbox();
      res.status(201).json({
        accepted: valid.length,
        invalid: recipients.length - valid.length,
        emails,
      });
    },
  );
  app.get("/api/emails", auth, async (req: Request, res: Response) => {
    const page = Math.max(1, Number(req.query.page) || 1),
      limit = Math.min(100, Math.max(1, Number(req.query.limit) || 25)),
      status = String(req.query.status || ""),
      q = String(req.query.q || "");
    if (q) {
      try {
        const filters: any[] = [{ term: { userId: req.session.userId } }];
        if (status === "ATTENTION")
          filters.push({
            terms: { status: ["PROCESSING", "FAILED", "UNKNOWN"] },
          });
        else if (
          ["SCHEDULED", "PROCESSING", "SENT", "FAILED", "UNKNOWN"].includes(
            status,
          )
        )
          filters.push({ term: { status } });
        const result = await elastic.search({
          index: "emails",
          query: {
            bool: {
              filter: filters,
              must: [
                {
                  multi_match: {
                    query: q,
                    fields: ["recipient", "subject", "body"],
                  },
                },
              ],
            },
          },
          from: (page - 1) * limit,
          size: limit,
        });
        const ids = result.hits.hits.map((x) => String(x._id));
        if (ids.length) {
          const where: any = { id: { in: ids }, userId: req.session.userId };
          if (status === "ATTENTION")
            where.status = { in: ["PROCESSING", "FAILED", "UNKNOWN"] };
          else if (
            ["SCHEDULED", "PROCESSING", "SENT", "FAILED", "UNKNOWN"].includes(
              status,
            )
          )
            where.status = status;
          const emails = await prisma.email.findMany({
            where,
            include: { sender: true },
          });
          if (emails.length)
            return res.json({
              emails,
              total:
                typeof result.hits.total === "number"
                  ? result.hits.total
                  : (result.hits.total?.value ?? 0),
              page,
              limit,
            });
        }
      } catch {
        /* PostgreSQL fallback below */
      }
    }
    const where: any = { userId: req.session.userId };
    if (status === "ATTENTION")
      where.status = { in: ["PROCESSING", "FAILED", "UNKNOWN"] };
    else if (
      ["SCHEDULED", "PROCESSING", "SENT", "FAILED", "UNKNOWN"].includes(status)
    )
      where.status = status;
    if (q)
      where.OR = [
        { recipient: { contains: q, mode: "insensitive" } },
        { subject: { contains: q, mode: "insensitive" } },
        { body: { contains: q, mode: "insensitive" } },
      ];
    const [emails, total] = await Promise.all([
      prisma.email.findMany({
        where,
        include: { sender: true },
        orderBy: [{ scheduledAt: "desc" }, { createdAt: "desc" }],
        skip: (page - 1) * limit,
        take: limit,
      }),
      prisma.email.count({ where }),
    ]);
    res.json({ emails, total, page, limit });
  });
  app.get("/auth/slack", auth, (req: Request, res: Response) => {
    if (
      !env.SLACK_CLIENT_ID ||
      !env.SLACK_CLIENT_SECRET ||
      !env.TOKEN_ENCRYPTION_KEY
    )
      return res
        .status(503)
        .json({ error: "Slack OAuth and token encryption are not configured" });
    const state = randomUUID();
    req.session.oauthState = state;
    res.redirect(
      `https://slack.com/oauth/v2/authorize?client_id=${encodeURIComponent(env.SLACK_CLIENT_ID)}&scope=chat:write,im:write,users:read&redirect_uri=${encodeURIComponent(env.SLACK_CALLBACK_URL)}&state=${state}`,
    );
  });
  app.get("/auth/slack/callback", async (req: Request, res: Response) => {
    if (
      !req.session.userId ||
      !req.query.code ||
      req.query.state !== req.session.oauthState
    )
      return res.status(400).send("Invalid Slack OAuth state");
    try {
      const response = await fetch("https://slack.com/api/oauth.v2.access", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          client_id: env.SLACK_CLIENT_ID || "",
          client_secret: env.SLACK_CLIENT_SECRET || "",
          code: String(req.query.code),
          redirect_uri: env.SLACK_CALLBACK_URL,
        }),
      });
      const data = (await response.json()) as any;
      if (!data.ok) throw new Error("Slack authorization failed");
      const token = seal(data.access_token);
      await prisma.user.update({
        where: { id: req.session.userId },
        data: {
          slackToken: token,
          slackTeamId: data.team?.id,
          slackUserId: data.authed_user?.id,
        },
      });
      res.redirect(webBase());
    } catch {
      res.redirect(`${webBase()}/?slack=failed`);
    }
  });
  app.get("/api/slack/status", auth, async (req: Request, res: Response) => {
    const u = await prisma.user.findUnique({
      where: { id: req.session.userId },
      select: { slackToken: true, slackTeamId: true },
    });
    res.json({ connected: !!u?.slackToken, teamId: u?.slackTeamId });
  });
  app.delete("/api/slack", auth, async (req: Request, res: Response) => {
    const u = await prisma.user.findUnique({
      where: { id: req.session.userId },
      select: { slackToken: true },
    });
    if (u?.slackToken)
      try {
        await fetch("https://slack.com/api/auth.revoke", {
          method: "POST",
          headers: {
            authorization: `Bearer ${unseal(u.slackToken)}`,
            "content-type": "application/x-www-form-urlencoded",
          },
          body: "test=false",
        });
      } catch {
        /* Remove local authorization even if Slack is temporarily unavailable. */
      }
    await prisma.user.update({
      where: { id: req.session.userId },
      data: { slackToken: null, slackTeamId: null, slackUserId: null },
    });
    res.json({ ok: true });
  });
  const queueAdmin = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ) => {
    if (!req.session.userId)
      return res.status(401).json({ error: "Authentication required" });
    const allowed = env.QUEUE_ADMIN_EMAILS.split(",")
      .map((x) => x.trim().toLowerCase())
      .filter(Boolean);
    const user = await prisma.user.findUnique({
      where: { id: req.session.userId },
      select: { email: true },
    });
    if (!user || !allowed.includes(user.email.toLowerCase()))
      return res
        .status(403)
        .json({ error: "Queue administrator access required" });
    next();
  };
  const board = new ExpressAdapter();
  board.setBasePath("/admin/queues");
  createBullBoard({ queues: [new BullMQAdapter(queue)], serverAdapter: board });
  app.use("/admin/queues", queueAdmin, board.getRouter());
  // Integration-safe endpoint for reindexing this tenant's authoritative PostgreSQL rows.
  app.post("/api/search/reindex", auth, async (req: Request, res: Response) => {
    const rows = await prisma.email.findMany({
      where: { userId: req.session.userId },
      take: 5000,
    });
    for (const row of rows) await indexEmail(row);
    res.json({ indexed: rows.length });
  });
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    console.error(
      "Request failed",
      err instanceof Error ? err.message : "unknown",
    );
    res.status(500).json({ error: "Internal server error" });
  });
  void dispatchOutbox().catch((e) =>
    console.error(
      "Outbox recovery failed",
      e instanceof Error ? e.message : "unknown",
    ),
  );
  recoveryTimer = setInterval(
    () =>
      void dispatchOutbox().catch((e) =>
        console.error(
          "Outbox recovery failed",
          e instanceof Error ? e.message : "unknown",
        ),
      ),
    5000,
  );
  recoveryTimer.unref();
  void runWorker().catch((e) =>
    console.error(
      "Worker startup failed",
      e instanceof Error ? e.message : "unknown",
    ),
  );
  return app;
}
export async function shutdownServer() {
  if (recoveryTimer) clearInterval(recoveryTimer);
  await shutdownQueue();
  await prisma.$disconnect();
}
