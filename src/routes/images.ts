import type { FastifyInstance } from "fastify";
import fs from "node:fs";
import path from "node:path";
import { db } from "../db.js";
import type { ImageRow } from "../types.js";

export default async function imageRoutes(app: FastifyInstance): Promise<void> {
  app.get<{ Params: { id: string } }>("/api/images/:id", async (req, reply) => {
    const img = db
      .prepare<[string], ImageRow>(`SELECT * FROM images WHERE id = ?`)
      .get(req.params.id);
    if (!img || !img.path) {
      reply.code(404);
      return { error: "not found" };
    }
    if (!fs.existsSync(img.path)) {
      reply.code(410);
      return { error: "image file missing" };
    }
    reply.type("image/png");
    reply.header("Cache-Control", "private, max-age=86400");
    return reply.send(fs.createReadStream(img.path));
  });

  app.get<{ Params: { id: string } }>("/api/images/:id/download", async (req, reply) => {
    const img = db
      .prepare<[string], ImageRow>(`SELECT * FROM images WHERE id = ?`)
      .get(req.params.id);
    if (!img || !img.path) {
      reply.code(404);
      return { error: "not found" };
    }
    if (!fs.existsSync(img.path)) {
      reply.code(410);
      return { error: "image file missing" };
    }
    const filename = `${path.basename(path.dirname(img.path))}-${img.idx}.png`;
    reply.type("image/png");
    reply.header("Content-Disposition", `attachment; filename="${filename}"`);
    return reply.send(fs.createReadStream(img.path));
  });
}
