import { describe, it, expect, vi } from "vitest";
import {
  classifySmtpFailure,
  createEmailDeliveryProcessor,
  type DeliveryDependencies,
  type DeliveryEmail,
  type MailState,
} from "./delivery.js";

function harness(overrides: Partial<DeliveryDependencies> = {}) {
  let state: MailState = "SCHEDULED";
  let sent = 0;
  const email: DeliveryEmail = {
    id: "mail-1",
    userId: "user-1",
    senderId: "sender-1",
    recipient: "to@example.test",
    subject: "hello",
    body: "hi",
    status: state,
    scheduledAt: new Date(),
    sentAt: null,
    sender: { email: "from@example.test", name: null },
  };
  const deps: DeliveryDependencies = {
    find: vi.fn(async () => ({ ...email, status: state })),
    reserve: vi.fn(async () => ({ ok: true, waitMs: 0 })),
    acquire: vi.fn(async () => {
      if (state !== "SCHEDULED" && state !== "FAILED") return false;
      state = "PROCESSING";
      return true;
    }),
    markUnknown: vi.fn(async () => {
      if (state === "PROCESSING") state = "UNKNOWN";
    }),
    markFailed: vi.fn(async () => {
      if (state === "PROCESSING") state = "FAILED";
    }),
    markSent: vi.fn(async () => {
      state = "SENT";
    }),
    send: vi.fn(async () => {
      sent++;
      return { messageId: "msg-1", previewUrl: "https://preview.test/1" };
    }),
    index: vi.fn(async () => {}),
    ...overrides,
  };
  return {
    deps,
    get state() {
      return state;
    },
    get sent() {
      return sent;
    },
    setState(value: MailState) {
      state = value;
    },
    processor: () => createEmailDeliveryProcessor(deps)("mail-1"),
  };
}

describe("SMTP failure classification", () => {
  it("retries explicit temporary SMTP rejection, stops permanent rejection, and fences ambiguous outcomes", () => {
    expect(classifySmtpFailure({ responseCode: 451, command: "DATA" })).toBe(
      "retryable",
    );
    expect(classifySmtpFailure({ responseCode: 550, command: "RCPT TO" })).toBe(
      "permanent",
    );
    expect(
      classifySmtpFailure(
        new Error("Ethereal SMTP credentials are not configured"),
      ),
    ).toBe("permanent");
    expect(classifySmtpFailure({ code: "ETIMEDOUT", command: "DATA" })).toBe(
      "ambiguous",
    );
  });
});

describe("email delivery state machine", () => {
  it("sends at most once when a stalled/duplicate delivery sees PROCESSING", async () => {
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>((resolve) => {
        release = resolve;
      }),
      entered = new Promise<void>((resolve) => {
        started = resolve;
      });
    const h = harness({
      send: vi.fn(async () => {
        started();
        await gate;
        return { messageId: "msg-1" };
      }),
    });
    const first = h.processor();
    await entered;
    const duplicate = await h.processor();
    expect(duplicate.kind).toBe("ignored");
    expect(h.sent).toBe(0);
    release();
    expect((await first).kind).toBe("sent");
    expect(h.state).toBe("SENT");
    expect(h.deps.send).toHaveBeenCalledTimes(1);
  });
  it("marks an unresolved PROCESSING row UNKNOWN after a worker restart without resending", async () => {
    const h = harness();
    h.setState("PROCESSING");
    expect((await h.processor()).kind).toBe("ignored");
    expect(h.state).toBe("UNKNOWN");
    expect(h.deps.send).not.toHaveBeenCalled();
  });
  it("does not retry an ambiguous SMTP outcome", async () => {
    const h = harness({
      send: vi.fn(async () => {
        throw Object.assign(new Error("socket timed out"), {
          code: "ETIMEDOUT",
          command: "DATA",
        });
      }),
    });
    expect((await h.processor()).kind).toBe("ignored");
    expect(h.state).toBe("UNKNOWN");
    expect((await h.processor()).kind).toBe("ignored");
    expect(h.deps.send).toHaveBeenCalledTimes(1);
  });
  it("retries a definite temporary SMTP rejection but not a permanent one", async () => {
    const send = vi
      .fn()
      .mockRejectedValueOnce(
        Object.assign(new Error("try later"), {
          responseCode: 451,
          command: "DATA",
        }),
      )
      .mockResolvedValueOnce({ messageId: "msg-1" });
    const h = harness({ send });
    await expect(h.processor()).rejects.toThrow("try later");
    expect(h.state).toBe("FAILED");
    expect((await h.processor()).kind).toBe("sent");
    expect(send).toHaveBeenCalledTimes(2);
    expect(h.state).toBe("SENT");
    const permanent = harness({
      send: vi.fn(async () => {
        throw Object.assign(new Error("mailbox rejected"), {
          responseCode: 550,
          command: "RCPT TO",
        });
      }),
    });
    expect((await permanent.processor()).kind).toBe("ignored");
    expect(permanent.state).toBe("FAILED");
    expect(permanent.deps.send).toHaveBeenCalledTimes(1);
  });
  it("suppresses a resend if SMTP succeeded but persisting SENT failed", async () => {
    const h = harness({
      markSent: vi.fn(async () => {
        throw new Error("database unavailable");
      }),
    });
    await expect(h.processor()).rejects.toThrow("database unavailable");
    expect(h.state).toBe("PROCESSING");
    expect((await h.processor()).kind).toBe("ignored");
    expect(h.state).toBe("UNKNOWN");
    expect(h.deps.send).toHaveBeenCalledTimes(1);
  });
  it("defers rate-limited work without claiming or sending it", async () => {
    const h = harness({
      reserve: vi.fn(async () => ({ ok: false, waitMs: 1234 })),
    });
    expect(await h.processor()).toEqual({ kind: "deferred", waitMs: 1234 });
    expect(h.deps.acquire).not.toHaveBeenCalled();
    expect(h.deps.send).not.toHaveBeenCalled();
  });
  it("ignores search-index failures after successful SMTP delivery", async () => {
    const h = harness({
      index: vi.fn(async () => {
        throw new Error("elasticsearch unavailable");
      }),
    });
    expect((await h.processor()).kind).toBe("sent");
    expect(h.state).toBe("SENT");
  });
});
