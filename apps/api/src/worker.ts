import { prisma } from "./store.js";
import { runWorker, shutdownQueue } from "./queue.js";
import { startOutboxRecovery } from "./recovery.js";

const stopRecovery = startOutboxRecovery();
let shuttingDown = false;

async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  stopRecovery();
  try {
    await shutdownQueue();
    await prisma.$disconnect();
  } catch (error) {
    console.error(
      "[MailQueue worker] Shutdown failed",
      error instanceof Error ? error.message : "unknown",
    );
    process.exitCode = 1;
  }
}

process.once("SIGTERM", () => void shutdown());
process.once("SIGINT", () => void shutdown());

void runWorker()
  .then(() => console.log("[MailQueue worker] BullMQ consumer started"))
  .catch(async (error: unknown) => {
    console.error(
      "[MailQueue worker] Startup failed",
      error instanceof Error ? error.message : "unknown",
    );
    process.exitCode = 1;
    await shutdown();
  });
