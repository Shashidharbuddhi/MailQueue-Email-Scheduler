import { describe, it, expect, vi } from "vitest";
import { notifyRateLimitOnce } from "./slack-notifications.js";

function fakeRedis() {
  let value: string | null = null;
  return {
    set: vi.fn(async (_key: string, next: string, ...args: unknown[]) => {
      if (args.includes("NX") && value) return null;
      value = next;
      return "OK";
    }),
    eval: vi.fn(
      async (
        _script: string,
        _keyCount: number,
        _key: string,
        token: string,
      ) => {
        if (value === token) value = null;
        return 1;
      },
    ),
  } as any;
}
const response = (body: unknown, ok = true) =>
  ({ ok, json: async () => body }) as Response;

describe("Slack rate-limit notifications", () => {
  it("opens a DM and posts through Slack Web API with the bot bearer token", async () => {
    const redis = fakeRedis(),
      fetcher = vi
        .fn()
        .mockResolvedValueOnce(response({ ok: true, channel: { id: "D123" } }))
        .mockResolvedValueOnce(response({ ok: true }));
    expect(
      await notifyRateLimitOnce(
        redis,
        {
          senderId: "s1",
          window: 12,
          token: "xoxb-test",
          userId: "U123",
          senderEmail: "sender@example.test",
        },
        fetcher,
      ),
    ).toBe(true);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(fetcher.mock.calls[0][0]).toBe(
      "https://slack.com/api/conversations.open",
    );
    expect(fetcher.mock.calls[0][1].headers.authorization).toBe(
      "Bearer xoxb-test",
    );
    expect(fetcher.mock.calls[1][0]).toBe(
      "https://slack.com/api/chat.postMessage",
    );
    expect(JSON.parse(fetcher.mock.calls[1][1].body)).toMatchObject({
      channel: "D123",
      text: expect.stringContaining("sender@example.test"),
    });
  });
  it("deduplicates concurrent/same-window alerts but releases the reservation after API failure", async () => {
    const redis = fakeRedis(),
      fetcher = vi
        .fn()
        .mockResolvedValue(response({ ok: true, channel: { id: "D123" } }));
    const args = {
      senderId: "s1",
      window: 12,
      token: "xoxb-test",
      userId: "U123",
      senderEmail: "sender@example.test",
    };
    const results = await Promise.all([
      notifyRateLimitOnce(redis, args, fetcher),
      notifyRateLimitOnce(redis, args, fetcher),
    ]);
    expect(results.sort()).toEqual([false, true]);
    expect(fetcher).toHaveBeenCalledTimes(2);
    const failedRedis = fakeRedis(),
      failedFetch = vi.fn().mockResolvedValueOnce(response({ ok: false }));
    await expect(
      notifyRateLimitOnce(failedRedis, args, failedFetch),
    ).rejects.toThrow();
    expect(failedRedis.eval).toHaveBeenCalledTimes(1);
    failedFetch.mockResolvedValue(
      response({ ok: true, channel: { id: "D123" } }),
    );
    expect(await notifyRateLimitOnce(failedRedis, args, failedFetch)).toBe(
      true,
    );
  });
});
