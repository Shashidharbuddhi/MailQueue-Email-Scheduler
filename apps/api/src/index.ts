import { createServer, shutdownServer } from "./server.js";
import { env } from "./config.js";
import { startOutboxRecovery } from "./recovery.js";
const stopRecovery = startOutboxRecovery();
const app = createServer();
const port = env.PORT ?? env.API_PORT;
const server = app.listen(port, () =>
  console.log(`[MailQueue API] Listening on port ${port}`),
);
let shuttingDown = false;
const shutdown = () => {
  if (shuttingDown) return;
  shuttingDown = true;
  stopRecovery();
  server.close(() => void shutdownServer().finally(() => process.exit(0)));
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
