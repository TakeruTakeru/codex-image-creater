import type { FastifyInstance } from "fastify";
import sharp from "sharp";
import { db, newId, now } from "../db.js";
import { config } from "../config.js";
import { uploadPath } from "../services/storage.js";

export default async function uploadRoutes(app: FastifyInstance): Promise<void> {
  app.post("/api/uploads", async (req, reply) => {
    const data = await req.file({ limits: { fileSize: config.maxUploadBytes } });
    if (!data) {
      reply.code(400);
      return { error: "file required" };
    }
    const buf = await data.toBuffer();
    if (buf.length === 0) {
      reply.code(400);
      return { error: "empty file" };
    }

    let pngBuf: Buffer;
    try {
      // 上限 1024 で十分: codex (= OpenAI vision) は 512px タイル単位で課金され、
      // 内部的にも 768〜1024 程度までしか参照しない。2048 で持っても無駄にトークンが膨らむだけ。
      pngBuf = await sharp(buf)
        .resize({ width: 1024, height: 1024, fit: "inside", withoutEnlargement: true })
        .png()
        .toBuffer();
    } catch (err) {
      reply.code(400);
      return { error: `invalid image: ${(err as Error).message}` };
    }

    const id = newId("upl");
    const target = uploadPath(id);
    const fs = await import("node:fs/promises");
    await fs.writeFile(target, pngBuf);

    db.prepare(`INSERT INTO uploads (id, thread_id, path, created_at) VALUES (?, NULL, ?, ?)`).run(
      id,
      target,
      now(),
    );
    return { id, url: `/api/uploads/${id}` };
  });

  app.get<{ Params: { id: string } }>("/api/uploads/:id", async (req, reply) => {
    const row = db
      .prepare<[string], { path: string }>(`SELECT path FROM uploads WHERE id = ?`)
      .get(req.params.id);
    if (!row) {
      reply.code(404);
      return { error: "not found" };
    }
    const fs = await import("node:fs");
    if (!fs.existsSync(row.path)) {
      reply.code(410);
      return { error: "upload file missing" };
    }
    reply.type("image/png");
    return reply.send(fs.createReadStream(row.path));
  });
}
