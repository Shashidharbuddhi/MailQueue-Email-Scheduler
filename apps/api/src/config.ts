import "dotenv/config";
import { z } from "zod";
import { randomBytes } from "node:crypto";
const schema = z.object({
  NODE_ENV: z.string().default("development"),
  API_PORT: z.coerce.number().default(4000),
  PORT: z.coerce.number().int().positive().optional(),
  API_URL: z.string().default("http://localhost:4000"),
  WEB_URL: z.string().default("http://localhost:5173"),
  DATABASE_URL: z.string().min(1).optional(),
  REDIS_URL: z.string().default("redis://localhost:6379"),
  ELASTICSEARCH_URL: z.string().default("http://localhost:9200"),
  ELASTICSEARCH_API_KEY: z.string().optional(),
  GOOGLE_CLIENT_ID: z.string().optional(),
  GOOGLE_CLIENT_SECRET: z.string().optional(),
  GOOGLE_CALLBACK_URL: z
    .string()
    .default("http://localhost:4000/auth/google/callback"),
  SESSION_SECRET: z.string().min(32).optional(),
  SLACK_CLIENT_ID: z.string().optional(),
  SLACK_CLIENT_SECRET: z.string().optional(),
  SLACK_CALLBACK_URL: z
    .string()
    .default("http://localhost:4000/auth/slack/callback"),
  ETHEREAL_HOST: z.string().default("smtp.ethereal.email"),
  ETHEREAL_PORT: z.coerce.number().default(587),
  ETHEREAL_USER: z.string().optional(),
  ETHEREAL_PASSWORD: z.string().optional(),
  WORKER_CONCURRENCY: z.coerce.number().int().positive().default(5),
  MIN_SEND_INTERVAL_MS: z.coerce.number().int().nonnegative().default(1000),
  SENDER_HOURLY_LIMIT: z.coerce.number().int().positive().default(100),
  QUEUE_ATTEMPTS: z.coerce.number().int().positive().default(5),
  QUEUE_BACKOFF_MS: z.coerce.number().int().positive().default(5000),
  TOKEN_ENCRYPTION_KEY: z.string().optional(),
  QUEUE_ADMIN_EMAILS: z.string().default(""),
});
const parsed = schema.parse(process.env);
if (
  parsed.NODE_ENV === "production" &&
  (!parsed.DATABASE_URL || !parsed.SESSION_SECRET)
)
  throw new Error(
    "DATABASE_URL and SESSION_SECRET must be explicitly configured in production",
  );
export const env = {
  ...parsed,
  DATABASE_URL:
    parsed.DATABASE_URL ??
    // Preserve the existing local database name and its Docker volume.
    "postgresql://scheduler:scheduler@localhost:5432/reachinbox?schema=public",
  SESSION_SECRET:
    parsed.SESSION_SECRET ?? randomBytes(32).toString("base64url"),
};
