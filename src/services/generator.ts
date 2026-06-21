import fs from "node:fs/promises";
import fsSync from "node:fs";
import { db, newId, now } from "../db.js";
import { config } from "../config.js";
import * as sse from "../sse.js";
import * as locks from "../locks.js";
import { generateImage } from "./openaiImages.js";
import {
  writeImagePng,
  imageDir,
  imagePath,
  prepareReferenceForCodex,
} from "./storage.js";
import { getCodexClient, type ImageGenerationItem, type TurnObserver } from "../codex/client.js";
import {
  formatUseCaseDirective,
  getUseCase,
  VARIATION_HINTS,
  type UseCase,
} from "../codex/prompts.js";
import type { GenerationRow, ImageRow, ThreadRow, UploadRow } from "../types.js";

export interface KickoffParams {
  threadId: string;
  userPrompt: string;
  referenceImageSource: ReferenceImageSource | null;
  useCase: UseCase;
}

export type ReferenceImageSource =
  | { kind: "upload"; uploadId: string; path: string }
  | { kind: "image"; imageId: string; path: string };

export interface KickoffResult {
  generationId: string;
  threadName: string;
}

export async function kickoffGeneration(params: KickoffParams): Promise<KickoffResult> {
  const { threadId, userPrompt, referenceImageSource, useCase } = params;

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

  // スレッドの use_case が未確定 (NULL) ならこのターンで lock する。
  // 既に確定済みなら request の値は無視してスレッドの値を採用 (タンパー防止)。
  const lockedUseCaseId = thread.use_case ?? useCase.id;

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
    if (thread.use_case == null) {
      db.prepare(`UPDATE threads SET use_case = ? WHERE id = ?`).run(lockedUseCaseId, threadId);
    }
  })();

  // 確定後の useCase で実行 (request の値ではなく lockedUseCaseId を使う)
  const effectiveUseCase = lockedUseCaseId === useCase.id ? useCase : getUseCase(lockedUseCaseId);

  runGeneration({
    threadId,
    codexThreadId: thread.codex_thread_id,
    generationId,
    userPrompt,
    referencePngPath,
    imageIds,
    shouldAutoTitle,
    useCase: effectiveUseCase,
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
  useCase: UseCase;
}

async function runGeneration(p: RunParams): Promise<void> {
  const { threadId, generationId, userPrompt, referencePngPath, imageIds, useCase } = p;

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

  // === Path 1: codex を 4 並列で叩く (1 thread = 1 image)。
  // 過去は同一 thread で逐次 4 枚出させてたが、ephemeral thread を 4 本同時に立てて
  // 体感 ~4× 速くする。多様性は VARIATION_HINTS で各 worker に異なる軸を割って担保。
  const codex = getCodexClient();
  if (codex) {
    try {
      await fs.mkdir(imageDir(threadId, generationId), { recursive: true });

      const setGenerating = db.prepare(
        `UPDATE images SET status = 'generating' WHERE id = ?`,
      );
      const setOk = db.prepare(
        `UPDATE images SET status = 'complete', path = ?, width = ?, height = ? WHERE id = ?`,
      );
      const setFail = db.prepare(`UPDATE images SET status = 'failed', error = ? WHERE id = ?`);

      const priorContext = buildPriorContext(threadId, generationId);
      const useCaseDirective = formatUseCaseDirective(useCase);

      // 参照画像は 1 度だけ最適化して 4 worker で共有する。
      let codexRefPath: string | undefined;
      let cleanupRef: (() => Promise<void>) | null = null;
      if (referencePngPath) {
        try {
          const prepared = await prepareReferenceForCodex(referencePngPath);
          codexRefPath = prepared.path;
          cleanupRef = prepared.cleanup;
        } catch (err) {
          console.warn(
            `[generator] reference prep failed, sending original: ${(err as Error).message}`,
          );
          codexRefPath = referencePngPath;
        }
      }

      const variants: string[] = new Array(4);

      // 各スロット固定の observer を作る。codex item id ↔ slot のマッピングは不要
      // (1 thread = 1 image = 1 slot なので)。
      const makeObserver = (idx: number): TurnObserver => {
        const imageId = imageIds[idx];
        return {
          onImageStarted() {
            setGenerating.run(imageId);
            sse.push(generationId, { type: "started", imageId, idx });
          },
          onImageCompleted(item) {
            if (item.revisedPrompt) variants[idx] = item.revisedPrompt;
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
            if (text) {
              sse.push(generationId, {
                type: "progress",
                imageId,
                idx,
                message: text.slice(0, 200),
              });
            }
          },
        };
      };

      try {
        await Promise.all(
          [0, 1, 2, 3].map(async (idx) => {
            const imageId = imageIds[idx];
            try {
              const { item } = await codex.runSingleImageTurn({
                userPrompt,
                referenceLocalImagePath: codexRefPath,
                observer: makeObserver(idx),
                priorContextText: priorContext,
                useCaseDirective: useCaseDirective || undefined,
                variantHint: VARIATION_HINTS[idx],
              });
              // codex が image_gen を呼ばずに turn を完走した稀ケースのフォロー。
              // (observer の onImageCompleted が走らないので、ここで failed に倒す)
              if (!item) {
                const row = db
                  .prepare<[string], { status: string }>(`SELECT status FROM images WHERE id = ?`)
                  .get(imageId);
                if (row && row.status !== "complete" && row.status !== "failed") {
                  setFail.run("codex worker produced no image", imageId);
                  sse.push(generationId, {
                    type: "error",
                    imageId,
                    idx,
                    message: "codex worker produced no image",
                  });
                }
              }
            } catch (err) {
              // 1 worker の例外は他を巻き込まずに failed として記録するだけ
              const msg = (err as Error).message || "unknown error";
              const row = db
                .prepare<[string], { status: string }>(`SELECT status FROM images WHERE id = ?`)
                .get(imageId);
              if (row && row.status !== "complete" && row.status !== "failed") {
                setFail.run(msg, imageId);
                sse.push(generationId, { type: "error", imageId, idx, message: msg });
              }
            }
          }),
        );
      } finally {
        if (cleanupRef) await cleanupRef();
      }

      // 取れた variants を保存 (空きは元プロンプトで埋め)
      const finalVariants: string[] = [];
      for (let i = 0; i < 4; i++) finalVariants.push(variants[i] ?? userPrompt);
      db.prepare(`UPDATE generations SET variants_json = ? WHERE id = ?`).run(
        JSON.stringify(finalVariants),
        generationId,
      );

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
    useCase,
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
  useCase: UseCase;
}

async function fallbackOpenAI(p: FallbackParams): Promise<void> {
  const { threadId, generationId, userPrompt, referencePngPath, imageIds, useCase } = p;

  // ユースケースの promptPrefix を userPrompt の前に織り込む (Path 2 は単発呼び出しなので
  // "Use case:" セクション形式は使わず prompt 本文に直接含める)。
  const merged = useCase.promptPrefix
    ? `${useCase.promptPrefix}\n\n${userPrompt}`
    : userPrompt;
  const variants = [merged, merged, merged, merged];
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

  // size=auto の時は parseSize に渡せないので null/null で記録する。
  const dims: [number | null, number | null] =
    useCase.aspect === "auto" ? [null, null] : parseSize(useCase.aspect);

  await Promise.all(
    imageIds.map(async (imageId, idx) => {
      try {
        const result = await generateImage({
          prompt: variants[idx],
          referencePngPath: referencePngPath ?? undefined,
          size: useCase.aspect,
          quality: useCase.quality,
        });
        const filePath = await writeImagePng(threadId, generationId, idx, result.b64);
        updateOk.run(filePath, dims[0], dims[1], imageId);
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

// このスレッドの過去 turn (現在の generation を除く) を、codex に渡すテキスト履歴に整形する。
// codex thread のメモリが生きていれば冗長だが、明示することで応答の一貫性が上がり、
// codex thread が再起動で消えたケースでも DB から context を復元できる。
function buildPriorContext(threadId: string, currentGenerationId: string): string | undefined {
  const prior = db
    .prepare<[string, string], GenerationRow>(
      `SELECT * FROM generations WHERE thread_id = ? AND id != ? ORDER BY created_at ASC`,
    )
    .all(threadId, currentGenerationId);
  if (prior.length === 0) return undefined;

  // 直近 8 ターンだけ含める (token 抑制)
  const recent = prior.slice(-8);
  const lines: string[] = [
    "Prior conversation in this thread (oldest first). Treat selected variants as the user's intent so far:",
  ];
  recent.forEach((g, i) => {
    const turnNo = prior.length - recent.length + i + 1;
    const isLatest = i === recent.length - 1;
    // 直近 1 ターンの brief は構図の根拠になるので truncate しない。
    // それ以前は 600 文字まで広げて、末尾の構図ディテールが落ちないようにする。
    const briefText = isLatest ? g.user_prompt : truncate(g.user_prompt, 600);
    lines.push(`Turn ${turnNo}:`);
    lines.push(`  Brief: ${briefText}`);
    if (g.selected_image_id) {
      const img = db
        .prepare<[string], ImageRow>(`SELECT * FROM images WHERE id = ?`)
        .get(g.selected_image_id);
      if (img) {
        const variants = parseVariants(g.variants_json);
        const v = variants[img.idx] ?? g.user_prompt;
        lines.push(`  Selected: variant #${img.idx + 1} — ${truncate(v, 240)}`);
      }
    }
  });
  lines.push("");
  lines.push(
    "Composition continuity: when the new brief does not redefine the subject or composition, treat the most recent brief above as the canonical composition. A reference image attached in a follow-up turn is typically a style/aesthetic sample rather than a new subject — apply only its visual treatment and keep the prior composition.",
  );
  return lines.join("\n");
}

function parseVariants(json: string): string[] {
  try {
    const v = JSON.parse(json);
    return Array.isArray(v) ? v.map((x) => String(x)) : [];
  } catch {
    return [];
  }
}

function truncate(s: string, max: number): string {
  if (s.length <= max) return s;
  return s.slice(0, max - 1) + "…";
}

export class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}
