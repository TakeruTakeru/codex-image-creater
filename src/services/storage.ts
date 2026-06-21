import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import { config } from "../config.js";

export function imageDir(threadId: string, generationId: string): string {
  return path.join(config.imagesDir, threadId, generationId);
}

export function imagePath(threadId: string, generationId: string, idx: number): string {
  return path.join(imageDir(threadId, generationId), `${idx}.png`);
}

export async function writeImagePng(
  threadId: string,
  generationId: string,
  idx: number,
  b64: string,
): Promise<string> {
  const dir = imageDir(threadId, generationId);
  await fs.mkdir(dir, { recursive: true });
  const filePath = imagePath(threadId, generationId, idx);
  await fs.writeFile(filePath, Buffer.from(b64, "base64"));
  return filePath;
}

export function uploadPath(uploadId: string): string {
  return path.join(config.uploadsDir, `${uploadId}.png`);
}

// codex に localImage で渡す直前に、サイズ・形式を最適化した一時ファイルを作る。
// 短辺 1024 max + JPG q85 で、原本 (PNG, UI 表示用) は触らない。
// 返り値の cleanup() を turn 終了後に必ず呼ぶこと (tmp ディレクトリごと消す)。
export async function prepareReferenceForCodex(
  srcPath: string,
): Promise<{ path: string; cleanup: () => Promise<void> }> {
  const buf = await sharp(srcPath)
    .resize({ width: 1024, height: 1024, fit: "inside", withoutEnlargement: true })
    .jpeg({ quality: 85, mozjpeg: true })
    .toBuffer();
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "codex-ref-"));
  const out = path.join(tmpDir, "ref.jpg");
  await fs.writeFile(out, buf);
  return {
    path: out,
    cleanup: async () => {
      try {
        await fs.rm(tmpDir, { recursive: true, force: true });
      } catch {
        /* best-effort */
      }
    },
  };
}
