export type MailState =
  | "SCHEDULED"
  | "PROCESSING"
  | "SENT"
  | "FAILED"
  | "UNKNOWN";
export type DeliveryEmail = {
  id: string;
  userId: string;
  senderId: string;
  recipient: string;
  subject: string;
  body: string;
  status: MailState;
  scheduledAt: Date;
  sentAt: Date | null;
  sender: { email: string; name: string | null };
};
export type MailResult = { messageId: string; previewUrl?: string | false };
export type DeliveryOutcome = {
  kind: "sent" | "ignored" | "deferred";
  waitMs?: number;
};
export type SmtpFailureKind = "retryable" | "permanent" | "ambiguous";

export function classifySmtpFailure(error: unknown): SmtpFailureKind {
  const e = error as {
    responseCode?: unknown;
    command?: unknown;
    code?: unknown;
  };
  const message =
    error instanceof Error
      ? error.message
      : String((e as { message?: unknown })?.message ?? "");
  // This happens before Nodemailer opens a socket, so SMTP cannot have accepted a message.
  if (message === "Ethereal SMTP credentials are not configured")
    return "permanent";
  const responseCode = Number(e?.responseCode);
  if (
    Number.isInteger(responseCode) &&
    responseCode >= 400 &&
    responseCode < 500
  )
    return "retryable";
  if (
    Number.isInteger(responseCode) &&
    responseCode >= 500 &&
    responseCode < 600
  )
    return "permanent";
  const command = String(e?.command ?? "").toUpperCase();
  if (["CONN", "EHLO", "AUTH", "MAIL FROM", "RCPT TO"].includes(command))
    return "retryable";
  return "ambiguous";
}

export interface DeliveryDependencies {
  find(emailId: string): Promise<DeliveryEmail | null>;
  reserve(
    senderId: string,
    emailId: string,
  ): Promise<{ ok: boolean; waitMs: number }>;
  acquire(emailId: string): Promise<boolean>;
  markUnknown(emailId: string): Promise<void>;
  markFailed(emailId: string, error: string): Promise<void>;
  markSent(
    email: DeliveryEmail,
    result: MailResult,
    sentAt: Date,
  ): Promise<void>;
  send(email: DeliveryEmail): Promise<MailResult>;
  index(email: DeliveryEmail, status: MailState, sentAt?: Date): Promise<void>;
}

export function createEmailDeliveryProcessor(deps: DeliveryDependencies) {
  return async function processEmail(
    emailId: string,
  ): Promise<DeliveryOutcome> {
    let email = await deps.find(emailId);
    if (!email || email.status === "SENT" || email.status === "UNKNOWN")
      return { kind: "ignored" };
    // A restarted/stalled job with PROCESSING has no durable SMTP result. Never send it again automatically.
    if (email.status === "PROCESSING") {
      await deps.markUnknown(emailId);
      return { kind: "ignored" };
    }
    const reservation = await deps.reserve(email.senderId, email.id);
    if (!reservation.ok)
      return { kind: "deferred", waitMs: reservation.waitMs };
    if (!(await deps.acquire(emailId))) {
      email = await deps.find(emailId);
      if (email?.status === "PROCESSING") {
        await deps.markUnknown(emailId);
        return { kind: "ignored" };
      }
      if (!email || email.status === "SENT" || email.status === "UNKNOWN")
        return { kind: "ignored" };
      throw new Error(
        "Email state changed while claiming delivery; retrying the job",
      );
    }
    let result: MailResult;
    try {
      result = await deps.send(email);
    } catch (error) {
      const kind = classifySmtpFailure(error);
      if (kind === "ambiguous") {
        await deps.markUnknown(emailId);
        await deps.index(email, "UNKNOWN").catch(() => {});
        return { kind: "ignored" };
      }
      const message =
        error instanceof Error ? error.message : "SMTP delivery rejected";
      await deps.markFailed(emailId, message);
      await deps.index(email, "FAILED").catch(() => {});
      if (kind === "retryable") throw error;
      return { kind: "ignored" };
    }
    const sentAt = new Date();
    // Do not turn a database error after SMTP acceptance into FAILED: the retry will see PROCESSING
    // and suppress a second SMTP attempt, leaving an explicit UNKNOWN result for reconciliation.
    await deps.markSent(email, result, sentAt);
    await deps.index(email, "SENT", sentAt).catch(() => {});
    return { kind: "sent" };
  };
}
