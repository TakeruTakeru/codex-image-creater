import fs from "node:fs/promises";
import fsSync from "node:fs";
import { db, newId, now } from "../db.js";
import { config } from "../config.js";
import * as sse from "../sse.js";
import * as locks from "../locks.js";
import { generateImage } from "./openaiImages.js";
import { writeImagePng, imageDir, imagePath } from "./storage.js";
import { getCodexClient, type ImageGenerationItem, type TurnObserver } from "../codex/client.js";
import type { GenerationRow, ImageRow, ThreadRow, UploadRow } from "../types.js";

export interface KickoffParams {
  threadId: string;
  userPrompt: string;
  referenceImageSource: ReferenceImageSource | null;
}

export type ReferenceImageSource =
  | { kind: "upload"; uploadId: string; path: string }
  | { kind: "image"; imageId: string; path: string };

export interface KickoffResult {
  generationId: string;
  threadName: string;
}

export async function kickoffGeneration(params: KickoffParams): Promise<KickoffResult> {
  const { threadId, userPrompt, referenceImageSource } = params;

  const thread = db
    .prepare<[string], ThreadRow>(`SELECT * FROM threads WHERE id = ? AND archived_at IS NULL`)
    .get(threadId);
  if (!thread) throw new HttpError(404, "thread not found");

  const usedRow = db
    .prepare<[string], { c: number }>(
      `SELECT COUNT(*) AS c FROM images i
       JOIN generations g ON g.id = i.generation_id
       WHERE g.thread_id = ?`,
    )
    .get(threadId);
  const used = usedRow?.c ?? 0;
  if (used + 4 > config.maxImagesPerThread) {
    throw new HttpError(
      429,
      `per-thread image limit reached (${used}/${config.maxImagesPerThread})`,
    );
  }

  if (!locks.tryAcquire(threadId)) {
    throw new HttpError(409, "another generation is already in progress for this thread");
  }

  const generationId = newId("gen");
  const createdAt = now();

  let parentGenerationId: string | null = null;
  let parentImageId: string | null = null;
  let referencePngPath: string | null = null;

  if (referenceImageSource) {
    if (referenceImageSource.kind === "image") {
      const img = db
        .prepare<[string], ImageRow>(`SELECT * FROM images WHERE id = ?`)
        .get(referenceImageSource.imageId);
      if (!img || !img.path) {
        locks.release(threadId);
        throw new HttpError(404, "reference image not found");
      }
      parentImageId = img.id;
      parentGenerationId = img.generation_id;
      referencePngPath = img.path;
    } else {
      const up = db
        .prepare<[string], UploadRow>(`SELECT * FROM uploads WHERE id = ?`)
        .get(referenceImageSource.uploadId);
      if (!up) {
        locks.release(threadId);
        throw new HttpError(404, "upload not found");
      }
      referencePngPath = up.path;
    }
  }

  const insertGen = db.prepare(
    `INSERT INTO generations
     (id, thread_id, parent_generation_id, parent_image_id, user_prompt, variants_json, selected_image_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?, NULL, ?)`,
  );
  const insertImg = db.prepare(
    `INSERT INTO images (id, generation_id, idx, path, width, height, status, error, created_at)
     VALUES (?, ?, ?, NULL, NULL, NULL, 'pending', NULL, ?)`,
  );

  // スレッド初回の生成かつ名前がデフォルト ("Thread …") のままなら、
  // 後で AI に短いタイトルを生成させる (ここでは DB を触らない)。
  const priorCount = db
    .prepare<[string], { c: number }>(
      `SELECT COUNT(*) AS c FROM generations WHERE thread_id = ?`,
    )
    .get(threadId)?.c ?? 0;
  const shouldAutoTitle = priorCount === 0 && /^Thread /.test(thread.name);

  const imageIds: string[] = [];
  db.transaction(() => {
    insertGen.run(
      generationId,
      threadId,
      parentGenerationId,
      parentImageId,
      userPrompt,
      "[]",
      createdAt,
    );
    for (let i = 0; i < 4; i++) {
      const id = newId("img");
      imageIds.push(id);
      insertImg.run(id, generationId, i, createdAt);
    }
  })();

  runGeneration({
    threadId,
    codexThreadId: thread.codex_thread_id,
    generationId,
    userPrompt,
    referencePngPath,
    imageIds,
    shouldAutoTitle,
  }).finally(() => locks.release(threadId));

  return { generationId, threadName: thread.name };
}

// codex の応答から余計な装飾を剥がして 1 行のタイトルに整形する。
function sanitizeTitle(raw: string | null | undefined): string {
  if (!raw) return "";
  const firstLine = raw.split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? "";
  // 引用符・かぎ括弧・末尾の句読点を剥がす
  let s = firstLine
    .replace(/^[「『"'`\s]+/, "")
    .replace(/[」』"'`。．.\s]+$/, "")
    .trim();
  if (s.length > 30) s = s.slice(0, 29) + "…";
  return s;
}

// AI が使えない時の最終フォールバック。プロンプト先頭を短く切る。
function shortFallbackTitle(prompt: string): string {
  const firstLine = prompt.split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? "";
  const collapsed = firstLine.replace(/\s+/g, " ").trim();
  if (!collapsed) return "";
  if (collapsed.length <= 14) return collapsed;
  return collapsed.slice(0, 13) + "…";
}

// 非同期で AI タイトルを生成し、DB を更新して SSE で push。
// ユーザーが手動でリネームしていたら何もしない。
async function generateAndApplyTitle(
  threadId: string,
  generationId: string,
  userPrompt: string,
): Promise<void> {
  const codex = getCodexClient();
  let title = "";
  if (codex) {
    try {
      const raw = await codex.runTitleTurn(userPrompt);
      title = sanitizeTitle(raw);
    } catch (err) {
      console.warn(`[title] codex failed: ${(err as Error).message}`);
    }
  }
  if (!title) title = shortFallbackTitle(userPrompt);
  if (!title) return;
  // ユーザーが手動リネーム済みなら触らない
  const cur = db
    .prepare<[string], { name: string }>(`SELECT name FROM threads WHERE id = ?`)
    .get(threadId);
  if (!cur || !/^Thread /.test(cur.name)) return;
  db.prepare(`UPDATE threads SET name = ? WHERE id = ?`).run(title, threadId);
  sse.push(generationId, { type: "threadRenamed", threadId, name: title });
}

interface RunParams {
  threadId: string;
  codexThreadId: string | null;
  generationId: string;
  userPrompt: string;
  referencePngPath: string | null;
  imageIds: string[];
  shouldAutoTitle: boolean;
}

async function runGeneration(p: RunParams): Promise<void> {
  const { threadId, codexThreadId, generationId, userPrompt, referencePngPath, imageIds } = p;

  // 画像生成と並行して AI タイトルも作る。画像のほうが基本長いので大抵 done より先に終わる。
  const titlePromise: Promise<void> = p.shouldAutoTitle
    ? generateAndApplyTitle(threadId, generationId, userPrompt).catch((err) => {
        console.warn(`[title] unexpected error: ${(err as Error).message}`);
      })
    : Promise.resolve();

  // done を流す前に呼ぶ。タイトルが万一遅れた時のために 8 秒で諦める。
  const awaitTitleBeforeDone = async (): Promise<void> => {
    await Promise.race([
      titlePromise,
      new Promise<void>((resolve) => setTimeout(resolve, 8000)),
    ]);
  };

  // === Path 1: codex (image_gen ツールで 4 枚並列生成、進捗を SSE で stream) ===
  const codex = getCodexClient();
  if (codex && codexThreadId) {
    try {
      await fs.mkdir(imageDir(threadId, generationId), { recursive: true });

      // codex の item id ↔ 我々のスロット (idx) を到着順で割り当て
      const codexIdToSlot = new Map<string, number>();
      let nextSlot = 0;
      const variants: string[] = [];

      const setGenerating = db.prepare(
        `UPDATE images SET status = 'generating' WHERE id = ?`,
      );
      const setOk = db.prepare(
        `UPDATE images SET status = 'complete', path = ?, width = ?, height = ? WHERE id = ?`,
      );
      const setFail = db.prepare(`UPDATE images SET status = 'failed', error = ? WHERE id = ?`);

      const observer: TurnObserver = {
        onImageStarted(item) {
          if (nextSlot >= 4) return;
          const idx = nextSlot++;
          codexIdToSlot.set(item.id, idx);
          const imageId = imageIds[idx];
          setGenerating.run(imageId);
          sse.push(generationId, { type: "started", imageId, idx });
        },
        onImageCompleted(item) {
          let idx = codexIdToSlot.get(item.id);
          if (idx === undefined) {
            // start を取り逃した場合のフォールバック
            if (nextSlot >= 4) return;
            idx = nextSlot++;
            codexIdToSlot.set(item.id, idx);
          }
          const imageId = imageIds[idx];
          if (item.revisedPrompt) variants[idx] = item.revisedPrompt;
          // codex 0.141+ は savedPath を返さず result に base64 PNG を埋め込む。
          // 旧版互換のため savedPath があればそれを優先コピーする。
          const inlinePng = !item.savedPath ? decodeBase64Png(item.result) : null;
          if (!item.savedPath && !inlinePng) {
            const detail = item.result ? item.result.slice(0, 200) : "no image data";
            setFail.run(detail, imageId);
            sse.push(generationId, { type: "error", imageId, idx, message: "no image data" });
            return;
          }
          try {
            const dest = imagePath(threadId, generationId, idx);
            if (item.savedPath) {
              fsSync.copyFileSync(item.savedPath, dest);
            } else {
              fsSync.writeFileSync(dest, inlinePng!);
            }
            setOk.run(dest, null, null, imageId);
            sse.push(generationId, { type: "complete", imageId, idx });
          } catch (err) {
            const msg = (err as Error).message;
            setFail.run(msg, imageId);
            sse.push(generationId, { type: "error", imageId, idx, message: msg });
          }
        },
        onAgentMessage(text) {
          // 簡易プログレス: agent が一言喋ったらそのままユーザーに見せる
          if (text && nextSlot < 4) {
            sse.push(generationId, {
              type: "progress",
              imageId: imageIds[Math.min(nextSlot, 3)],
              idx: Math.min(nextSlot, 3),
              message: text.slice(0, 200),
            });
          }
        },
      };

      const { threadId: activeCodexThreadId } = await codex.runImageGenerationTurn(
        codexThreadId,
        userPrompt,
        referencePngPath ?? undefined,
        observer,
      );
      if (activeCodexThreadId !== codexThreadId) {
        db.prepare(`UPDATE threads SET codex_thread_id = ? WHERE id = ?`).run(
          activeCodexThreadId,
          threadId,
        );
      }

      // 取れた variants を保存 (空きは元プロンプトで埋め)
      const finalVariants: string[] = [];
      for (let i = 0; i < 4; i++) finalVariants.push(variants[i] ?? userPrompt);
      db.prepare(`UPDATE generations SET variants_json = ? WHERE id = ?`).run(
        JSON.stringify(finalVariants),
        generationId,
      );

      // codex が 4 枚出さなかった場合: 残ったスロットは failed に
      for (let i = nextSlot; i < 4; i++) {
        const imageId = imageIds[i];
        const row = db
          .prepare<[string], { status: string }>(`SELECT status FROM images WHERE id = ?`)
          .get(imageId);
        if (row && row.status !== "complete" && row.status !== "failed") {
          setFail.run("codex produced fewer than 4 images", imageId);
          sse.push(generationId, {
            type: "error",
            imageId,
            idx: i,
            message: "codex produced fewer than 4 images",
          });
        }
      }

      const completedCount = db
        .prepare<[string], { c: number }>(
          `SELECT COUNT(*) AS c FROM images WHERE generation_id = ? AND status = 'complete'`,
        )
        .get(generationId)?.c ?? 0;
      if (completedCount === 0) throw new Error(`codex produced no usable images`);

      await awaitTitleBeforeDone();
      sse.push(generationId, { type: "done", generationId });
      return;
    } catch (err) {
      console.warn(
        `[generator] codex image gen failed, falling back to direct OpenAI: ${(err as Error).message}`,
      );
    }
  }

  // === Path 2: OpenAI Images API 直接 (codex 不可時のフォールバック) ===
  await fallbackOpenAI({
    threadId,
    generationId,
    userPrompt,
    referencePngPath,
    imageIds,
  });
  await awaitTitleBeforeDone();
  sse.push(generationId, { type: "done", generationId });
}

interface FallbackParams {
  threadId: string;
  generationId: string;
  userPrompt: string;
  referencePngPath: string | null;
  imageIds: string[];
}

async function fallbackOpenAI(p: FallbackParams): Promise<void> {
  const { threadId, generationId, userPrompt, referencePngPath, imageIds } = p;

  const variants = [userPrompt, userPrompt, userPrompt, userPrompt];
  db.prepare(`UPDATE generations SET variants_json = ? WHERE id = ?`).run(
    JSON.stringify(variants),
    generationId,
  );

  const updateOk = db.prepare(
    `UPDATE images SET status = 'complete', path = ?, width = ?, height = ? WHERE id = ?`,
  );
  const updateFail = db.prepare(
    `UPDATE images SET status = 'failed', error = ? WHERE id = ?`,
  );

  await Promise.all(
    imageIds.map(async (imageId, idx) => {
      try {
        const result = await generateImage({
          prompt: variants[idx],
          referencePngPath: referencePngPath ?? undefined,
        });
        const filePath = await writeImagePng(threadId, generationId, idx, result.b64);
        const [w, h] = parseSize(config.imageSize);
        updateOk.run(filePath, w, h, imageId);
        sse.push(generationId, { type: "complete", imageId, idx });
      } catch (err) {
        const msg = (err as Error).message || "unknown error";
        updateFail.run(msg, imageId);
        sse.push(generationId, { type: "error", imageId, idx, message: msg });
      }
    }),
  );
}

// codex の imageGeneration item.result に入る base64 を PNG バイト列にデコードする。
// PNG シグネチャ (89 50 4E 47 0D 0A 1A 0A) を検証し、画像でなければ null を返す
// (status=failed の item では result にエラー文言が入りうるため誤書き込みを防ぐ)。
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
function decodeBase64Png(result: string | null): Buffer | null {
  if (!result || result.length < 100) return null;
  let buf: Buffer;
  try {
    buf = Buffer.from(result, "base64");
  } catch {
    return null;
  }
  if (buf.length < 8 || !buf.subarray(0, 8).equals(PNG_MAGIC)) return null;
  return buf;
}

function parseSize(size: string): [number, number] {
  const m = size.match(/^(\d+)x(\d+)$/);
  if (!m) return [1024, 1024];
  return [parseInt(m[1], 10), parseInt(m[2], 10)];
}

export class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}
