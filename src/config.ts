import "dotenv/config";
import path from "node:path";

function bool(v: string | undefined, defaultValue: boolean): boolean {
  if (v === undefined) return defaultValue;
  return v === "1" || v.toLowerCase() === "true";
}

function int(v: string | undefined, defaultValue: number): number {
  const n = v ? parseInt(v, 10) : NaN;
  return Number.isFinite(n) ? n : defaultValue;
}

const ROOT = path.resolve(import.meta.dirname, "..");

export const config = {
  root: ROOT,
  publicDir: path.join(ROOT, "public"),
  dataDir: path.join(ROOT, "data"),
  imagesDir: path.join(ROOT, "data", "images"),
  uploadsDir: path.join(ROOT, "data", "uploads"),
  dbPath: path.join(ROOT, "data", "app.db"),

  host: process.env.HOST ?? "127.0.0.1",
  port: int(process.env.PORT, 3000),

  openaiApiKey: process.env.OPENAI_API_KEY ?? "",
  imageModel: process.env.IMAGE_MODEL ?? "gpt-image-1",
  imageQuality: (process.env.IMAGE_QUALITY ?? "medium") as "low" | "medium" | "high",
  imageSize: process.env.IMAGE_SIZE ?? "1024x1024",

  codexEnabled: bool(process.env.CODEX_ENABLED, true),

  maxImagesPerThread: int(process.env.MAX_IMAGES_PER_THREAD, 200),
  maxUploadBytes: int(process.env.MAX_UPLOAD_BYTES, 4 * 1024 * 1024),
} as const;
