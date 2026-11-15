import { createServer, shutdownServer } from "./server.js";
import { env } from "./config.js";
const app = createServer();
const server = app.listen(env.API_PORT, () =>
  console.log(`API listening on ${env.API_PORT}`),
);
const shutdown = () =>
  server.close(() => void shutdownServer().finally(() => process.exit(0)));
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
