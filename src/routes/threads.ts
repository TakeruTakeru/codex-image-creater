import type { FastifyInstance } from "fastify";
import fs from "node:fs";
import path from "node:path";
import { db, newId, now } from "../db.js";
import { config } from "../config.js";
import { getCodexClient } from "../codex/client.js";
import type { GenerationRow, ImageRow, ThreadRow, UploadRow } from "../types.js";

export default async function threadsRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/threads", async () => {
    const rows = db
      .prepare<[], ThreadRow>(
        `SELECT * FROM threads WHERE archived_at IS NULL ORDER BY created_at DESC`,
      )
      .all();
    return rows.map(serializeThreadSummary);
  });

  app.post<{ Body: { name?: string } }>("/api/threads", async (req) => {
    const name = (req.body?.name ?? "").trim() || `Thread ${new Date().toLocaleString()}`;
    const id = newId("thr");
    const createdAt = now();

    let codexThreadId: string | null = null;
    const codex = getCodexClient();
    if (codex) {
      try {
        codexThreadId = await codex.startThread();
      } catch (err) {
        req.log.warn(`codex thread/start failed: ${(err as Error).message}`);
      }
    }

    db.prepare(
      `INSERT INTO threads (id, codex_thread_id, name, created_at, archived_at) VALUES (?, ?, ?, ?, NULL)`,
    ).run(id, codexThreadId, name, createdAt);

    return serializeThreadSummary({
      id,
      codex_thread_id: codexThreadId,
      name,
      created_at: createdAt,
      archived_at: null,
      use_case: null,
    });
  });

  app.get<{ Params: { id: string } }>("/api/threads/:id", async (req, reply) => {
    const thread = db
      .prepare<[string], ThreadRow>(`SELECT * FROM threads WHERE id = ?`)
      .get(req.params.id);
    if (!thread) {
      reply.code(404);
      return { error: "thread not found" };
    }
    const generations = db
      .prepare<[string], GenerationRow>(
        `SELECT * FROM generations WHERE thread_id = ? ORDER BY created_at ASC`,
      )
      .all(req.params.id);
    const allImages = db
      .prepare<[string], ImageRow>(
        `SELECT i.* FROM images i
         JOIN generations g ON g.id = i.generation_id
         WHERE g.thread_id = ?
         ORDER BY g.created_at ASC, i.idx ASC`,
      )
      .all(req.params.id);
    const imagesByGen = new Map<string, ImageRow[]>();
    for (const img of allImages) {
      let arr = imagesByGen.get(img.generation_id);
      if (!arr) {
        arr = [];
        imagesByGen.set(img.generation_id, arr);
      }
      arr.push(img);
    }
    return {
      ...serializeThreadSummary(thread),
      generations: generations.map((g) => ({
        id: g.id,
        userPrompt: g.user_prompt,
        variants: safeParse(g.variants_json) ?? [],
        parentGenerationId: g.parent_generation_id,
        parentImageId: g.parent_image_id,
        selectedImageId: g.selected_image_id,
        createdAt: g.created_at,
        images: (imagesByGen.get(g.id) ?? []).map((i) => ({
          id: i.id,
          idx: i.idx,
          status: i.status,
          error: i.error,
          url: i.status === "complete" ? `/api/images/${i.id}` : null,
          downloadUrl: i.status === "complete" ? `/api/images/${i.id}/download` : null,
        })),
      })),
    };
  });

  app.patch<{ Params: { id: string }; Body: { name?: string } }>(
    "/api/threads/:id",
    async (req, reply) => {
      const raw = (req.body?.name ?? "").trim();
      if (!raw) {
        reply.code(400);
        return { error: "name is required" };
      }
      if (raw.length > 200) {
        reply.code(400);
        return { error: "name too long (max 200)" };
      }
      const r = db
        .prepare(`UPDATE threads SET name = ? WHERE id = ? AND archived_at IS NULL`)
        .run(raw, req.params.id);
      if (r.changes === 0) {
        reply.code(404);
        return { error: "not found or archived" };
      }
      const thread = db
        .prepare<[string], ThreadRow>(`SELECT * FROM threads WHERE id = ?`)
        .get(req.params.id);
      return serializeThreadSummary(thread!);
    },
  );

  app.post<{ Params: { id: string } }>("/api/threads/:id/archive", async (req, reply) => {
    const r = db
      .prepare(`UPDATE threads SET archived_at = ? WHERE id = ? AND archived_at IS NULL`)
      .run(now(), req.params.id);
    if (r.changes === 0) {
      reply.code(404);
      return { error: "not found or already archived" };
    }
    return { ok: true };
  });

  app.delete<{ Params: { id: string } }>("/api/threads/:id", async (req, reply) => {
    const threadId = req.params.id;
    const thread = db
      .prepare<[string], ThreadRow>(`SELECT * FROM threads WHERE id = ?`)
      .get(threadId);
    if (!thread) {
      reply.code(404);
      return { error: "thread not found" };
    }

    // 紐づくファイルを物理削除 (DB 削除より先: 失敗してもログに残せる)
    const uploads = db
      .prepare<[string], UploadRow>(`SELECT * FROM uploads WHERE thread_id = ?`)
      .all(threadId);
    for (const u of uploads) {
      if (u.path) safeUnlink(u.path, req);
    }
    const threadImagesDir = path.join(config.imagesDir, threadId);
    safeRmDir(threadImagesDir, req);

    // FK 制約があるので順番に削除。最後に thread を消す。
    db.transaction(() => {
      db.prepare(
        `DELETE FROM images WHERE generation_id IN (SELECT id FROM generations WHERE thread_id = ?)`,
      ).run(threadId);
      db.prepare(`DELETE FROM generations WHERE thread_id = ?`).run(threadId);
      db.prepare(`DELETE FROM uploads WHERE thread_id = ?`).run(threadId);
      db.prepare(`DELETE FROM threads WHERE id = ?`).run(threadId);
    })();

    return { ok: true };
  });
}

function safeUnlink(p: string, req: { log: { warn: (msg: string) => void } }): void {
  try {
    fs.unlinkSync(p);
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    if (e.code !== "ENOENT") req.log.warn(`unlink ${p} failed: ${e.message}`);
  }
}

function safeRmDir(p: string, req: { log: { warn: (msg: string) => void } }): void {
  try {
    fs.rmSync(p, { recursive: true, force: true });
  } catch (err) {
    req.log.warn(`rmdir ${p} failed: ${(err as Error).message}`);
  }
}

function serializeThreadSummary(t: ThreadRow): Record<string, unknown> {
  return {
    id: t.id,
    name: t.name,
    createdAt: t.created_at,
    codexThreadId: t.codex_thread_id,
    useCaseId: t.use_case ?? null,
  };
}

function safeParse(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}
