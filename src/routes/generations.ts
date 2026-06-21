import type { FastifyInstance } from "fastify";
import { db, now } from "../db.js";
import {
  HttpError,
  kickoffGeneration,
  type ReferenceImageSource,
} from "../services/generator.js";
import { getUseCase } from "../codex/prompts.js";
import type { GenerationRow, ImageRow } from "../types.js";

interface GenerateBody {
  prompt: string;
  referenceUploadId?: string | null;
  referenceImageId?: string | null;
  useCaseId?: string | null;
}

export default async function generationRoutes(app: FastifyInstance): Promise<void> {
  app.post<{ Params: { id: string }; Body: GenerateBody }>(
    "/api/threads/:id/generate",
    async (req, reply) => {
      const prompt = (req.body?.prompt ?? "").trim();
      if (!prompt) {
        reply.code(400);
        return { error: "prompt required" };
      }

      let referenceImageSource: ReferenceImageSource | null = null;
      if (req.body?.referenceImageId) {
        referenceImageSource = {
          kind: "image",
          imageId: req.body.referenceImageId,
          path: "",
        };
      } else if (req.body?.referenceUploadId) {
        referenceImageSource = {
          kind: "upload",
          uploadId: req.body.referenceUploadId,
          path: "",
        };
      }

      const useCase = getUseCase(req.body?.useCaseId);

      try {
        const { generationId, threadName } = await kickoffGeneration({
          threadId: req.params.id,
          userPrompt: prompt,
          referenceImageSource,
          useCase,
        });
        return { generationId, threadName };
      } catch (err) {
        if (err instanceof HttpError) {
          reply.code(err.status);
          return { error: err.message };
        }
        req.log.error(err);
        reply.code(500);
        return { error: (err as Error).message };
      }
    },
  );

  app.post<{ Params: { gid: string }; Body: { imageId: string } }>(
    "/api/generations/:gid/select",
    async (req, reply) => {
      const gen = db
        .prepare<[string], GenerationRow>(`SELECT * FROM generations WHERE id = ?`)
        .get(req.params.gid);
      if (!gen) {
        reply.code(404);
        return { error: "generation not found" };
      }
      const img = db
        .prepare<[string, string], ImageRow>(
          `SELECT * FROM images WHERE id = ? AND generation_id = ?`,
        )
        .get(req.body.imageId, req.params.gid);
      if (!img || img.status !== "complete") {
        reply.code(400);
        return { error: "image not selectable" };
      }
      db.prepare(`UPDATE generations SET selected_image_id = ? WHERE id = ?`).run(
        img.id,
        gen.id,
      );
      return { ok: true, selectedImageId: img.id };
    },
  );

  // touch
  void now;
}
