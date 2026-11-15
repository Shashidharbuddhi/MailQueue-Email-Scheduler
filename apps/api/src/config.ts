import 'dotenv/config';
import { z } from 'zod';
const schema = z.object({
  NODE_ENV:z.string().default('development'), API_PORT:z.coerce.number().default(4000), API_URL:z.string().default('http://localhost:4000'), WEB_URL:z.string().default('http://localhost:5173'),
  DATABASE_URL:z.string().min(1), REDIS_URL:z.string().default('redis://localhost:6379'), ELASTICSEARCH_URL:z.string().default('http://localhost:9200'),
  GOOGLE_CLIENT_ID:z.string().optional(), GOOGLE_CLIENT_SECRET:z.string().optional(), GOOGLE_CALLBACK_URL:z.string().default('http://localhost:4000/auth/google/callback'),
  SESSION_SECRET:z.string().min(32), SLACK_CLIENT_ID:z.string().optional(), SLACK_CLIENT_SECRET:z.string().optional(), SLACK_CALLBACK_URL:z.string().default('http://localhost:4000/auth/slack/callback'),
  ETHEREAL_HOST:z.string().default('smtp.ethereal.email'), ETHEREAL_PORT:z.coerce.number().default(587), ETHEREAL_USER:z.string().optional(), ETHEREAL_PASSWORD:z.string().optional(),
  WORKER_CONCURRENCY:z.coerce.number().int().positive().default(5), MIN_SEND_INTERVAL_MS:z.coerce.number().int().nonnegative().default(1000), SENDER_HOURLY_LIMIT:z.coerce.number().int().positive().default(100), QUEUE_ATTEMPTS:z.coerce.number().int().positive().default(5), QUEUE_BACKOFF_MS:z.coerce.number().int().positive().default(5000), TOKEN_ENCRYPTION_KEY:z.string().optional(), QUEUE_ADMIN_EMAILS:z.string().default('')
});
export const env=schema.parse(process.env);
