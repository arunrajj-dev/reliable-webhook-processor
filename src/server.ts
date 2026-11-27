import { createApp } from "./app.js";
import { checkoutConfig, createStripe, getConfig } from "./config.js";
import { createPool } from "./database.js";
import { log } from "./observability.js";

try {
  const config = getConfig(process.env);
  const checkout = checkoutConfig.safeParse(process.env);
  const db = createPool(config.DATABASE_URL);
  const app = createApp(
    db,
    createStripe(config.STRIPE_SECRET_KEY),
    config,
    checkout.data,
  );
  const server = app.listen(config.PORT, config.HOST, () =>
    log("http_listening", { port: config.PORT }),
  );
  server.requestTimeout = 15000;
  server.headersTimeout = 10000;
  server.keepAliveTimeout = 5000;
  server.setTimeout(25000, (socket) => socket.destroy());
  server.once("error", () => {
    log("http_listen_failed");
    void db.end();
    process.exitCode = 1;
  });
  const shutdown = () =>
    server.close(() => {
      void db.end();
    });
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
} catch {
  log("http_startup_failed");
  process.exitCode = 1;
}
