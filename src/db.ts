import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";
import { config } from "./config.js";

fs.mkdirSync(config.dataDir, { recursive: true });
fs.mkdirSync(config.imagesDir, { recursive: true });
fs.mkdirSync(config.uploadsDir, { recursive: true });

export const db = new Database(config.dbPath);
db.pragma("journal_mode = WAL");
db.pragma("foreign_keys = ON");

db.exec(`
  CREATE TABLE IF NOT EXISTS threads (
    id TEXT PRIMARY KEY,
    codex_thread_id TEXT,
    name TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    archived_at INTEGER,
    use_case TEXT
  );

  CREATE TABLE IF NOT EXISTS generations (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL REFERENCES threads(id),
    parent_generation_id TEXT REFERENCES generations(id),
    parent_image_id TEXT,
    user_prompt TEXT NOT NULL,
    variants_json TEXT NOT NULL,
    selected_image_id TEXT,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS images (
    id TEXT PRIMARY KEY,
    generation_id TEXT NOT NULL REFERENCES generations(id),
    idx INTEGER NOT NULL,
    path TEXT,
    width INTEGER,
    height INTEGER,
    status TEXT NOT NULL,
    error TEXT,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS uploads (
    id TEXT PRIMARY KEY,
    thread_id TEXT REFERENCES threads(id),
    path TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_generations_thread ON generations(thread_id);
  CREATE INDEX IF NOT EXISTS idx_images_generation ON images(generation_id);
`);

// 既存 DB 用の冪等 migration: threads に use_case 列を追加 (新規 DB では CREATE 時に作られている)
try {
  db.exec(`ALTER TABLE threads ADD COLUMN use_case TEXT`);
} catch (err) {
  if (!/duplicate column/i.test((err as Error).message)) throw err;
}

// クラッシュ復旧: 起動時に取り残された pending を failed に
db.prepare(
  `UPDATE images SET status = 'failed', error = 'orphaned: server restarted while pending' WHERE status = 'pending'`,
).run();

export function newId(prefix: string): string {
  const buf = new Uint8Array(12);
  crypto.getRandomValues(buf);
  const hex = Array.from(buf, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${prefix}_${hex}`;
}

export function now(): number {
  return Date.now();
}
