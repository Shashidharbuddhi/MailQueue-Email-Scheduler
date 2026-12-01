import { randomUUID } from "node:crypto";
import type { Redis } from "ioredis";

const releaseScript =
  "if redis.call('GET',KEYS[1])==ARGV[1] then return redis.call('DEL',KEYS[1]) else return 0 end";
type Fetcher = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export async function postRateLimitDm(
  token: string,
  userId: string,
  senderEmail: string,
  fetcher: Fetcher = fetch,
) {
  const headers = {
    authorization: `Bearer ${token}`,
    "content-type": "application/json; charset=utf-8",
  };
  const open = await fetcher("https://slack.com/api/conversations.open", {
    method: "POST",
    headers,
    body: JSON.stringify({ users: userId }),
    signal: AbortSignal.timeout(10000),
  });
  const opened = (await open.json()) as {
    ok: boolean;
    channel?: { id?: string };
  };
  if (!open.ok || !opened.ok || !opened.channel?.id)
    throw new Error("Slack conversation could not be opened");
  const message = await fetcher("https://slack.com/api/chat.postMessage", {
    method: "POST",
    headers,
    body: JSON.stringify({
      channel: opened.channel.id,
      text: `MailQueue: sender ${senderEmail} has reached the hourly email limit. Queued emails will resume in the next sending window.`,
    }),
    signal: AbortSignal.timeout(10000),
  });
  const sent = (await message.json()) as { ok: boolean };
  if (!message.ok || !sent.ok)
    throw new Error("Slack notification was rejected");
}

export async function notifyRateLimitOnce(
  redis: Redis,
  args: {
    senderId: string;
    window: number;
    token: string;
    userId: string;
    senderEmail: string;
  },
  fetcher: Fetcher = fetch,
) {
  const key = `alert:${args.senderId}:${args.window}`,
    lock = randomUUID();
  if ((await redis.set(key, lock, "EX", 30, "NX")) !== "OK") return false;
  try {
    await postRateLimitDm(args.token, args.userId, args.senderEmail, fetcher);
    await redis.set(key, "sent", "EX", 7200);
    return true;
  } catch (error) {
    await redis.eval(releaseScript, 1, key, lock).catch(() => {});
    throw error;
  }
}
