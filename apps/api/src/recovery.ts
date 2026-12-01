import { dispatchOutbox } from "./queue.js";

/** Publish only unpublished outbox rows; deterministic BullMQ IDs make
 * simultaneous API/worker recovery passes safe. */
export function startOutboxRecovery(intervalMs = 5000) {
  let running = false;
  const dispatch = () => {
    if (running) return;
    running = true;
    void dispatchOutbox()
      .catch((error: unknown) =>
        console.error(
          "[MailQueue] Transactional outbox recovery failed",
          error instanceof Error ? error.message : "unknown",
        ),
      )
      .finally(() => {
        running = false;
      });
  };
  dispatch();
  const timer = setInterval(dispatch, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
