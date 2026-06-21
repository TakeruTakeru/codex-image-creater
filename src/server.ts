import Fastify from "fastify";
import fastifyStatic from "@fastify/static";
import fastifyMultipart from "@fastify/multipart";
import path from "node:path";
import { config } from "./config.js";
import "./db.js"; // 副作用でマイグレーション
import threadsRoutes from "./routes/threads.js";
import generationRoutes from "./routes/generations.js";
import imageRoutes from "./routes/images.js";
import uploadRoutes from "./routes/uploads.js";
import eventRoutes from "./routes/events.js";
import { getCodexClient, shutdownCodex } from "./codex/client.js";

const app = Fastify({ logger: true });

// ループバック以外を弾く防御 (HOST=127.0.0.1 でバインドしていれば不要だが念のため)
app.addHook("onRequest", async (req, reply) => {
  const ip = req.ip;
  const localhost =
    ip === "127.0.0.1" || ip === "::1" || ip === "::ffff:127.0.0.1" || req.hostname.startsWith("127.") || req.hostname === "localhost";
  if (!localhost) {
    reply.code(403).send({ error: "only local connections allowed" });
  }
});

await app.register(fastifyStatic, {
  root: config.publicDir,
  prefix: "/",
});

await app.register(fastifyMultipart);

await app.register(threadsRoutes);
await app.register(generationRoutes);
await app.register(imageRoutes);
await app.register(uploadRoutes);
await app.register(eventRoutes);

// codex は遅延起動 (最初のスレッド作成リクエストで spawn)。
// 早期に warm-up したい場合はここで ensureStarted() を呼ぶ。
if (config.codexEnabled) {
  const codex = getCodexClient();
  if (codex) {
    codex.ensureStarted().catch((err: Error) => {
      app.log.warn(`codex warm start failed (will fallback per-request): ${err.message}`);
    });
  }
}

const shutdown = async (signal: string) => {
  app.log.info(`received ${signal}, shutting down`);
  shutdownCodex();
  await app.close();
  process.exit(0);
};
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));

try {
  await app.listen({ host: config.host, port: config.port });
  app.log.info(`codex-image-creater listening on http://${config.host}:${config.port}`);
  if (!config.openaiApiKey) {
    app.log.warn(`OPENAI_API_KEY is not set — image generation will fail`);
  }
} catch (err) {
  app.log.error(err);
  process.exit(1);
}
