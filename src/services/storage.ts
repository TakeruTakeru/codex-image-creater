import fs from "node:fs/promises";
import path from "node:path";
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
