import type { FastifyReply } from "fastify";
import type { SseEvent } from "./types.js";

interface Subscriber {
  reply: FastifyReply;
  raw: NodeJS.WritableStream;
}

const subscribers = new Map<string, Set<Subscriber>>();
const buffered = new Map<string, SseEvent[]>();
const BUFFER_LIMIT = 32;

export function subscribe(generationId: string, reply: FastifyReply): () => void {
  const raw = reply.raw;
  raw.setHeader("Content-Type", "text/event-stream");
  raw.setHeader("Cache-Control", "no-cache, no-transform");
  raw.setHeader("Connection", "keep-alive");
  raw.setHeader("X-Accel-Buffering", "no");
  raw.flushHeaders?.();

  const sub: Subscriber = { reply, raw };
  let set = subscribers.get(generationId);
  if (!set) {
    set = new Set();
    subscribers.set(generationId, set);
  }
  set.add(sub);

  // 接続前に発火したイベントの追い送り
  const pending = buffered.get(generationId);
  let alreadyDone = false;
  if (pending) {
    for (const ev of pending) {
      write(raw, ev);
      if (ev.type === "done") alreadyDone = true;
    }
  }
  if (alreadyDone) {
    // 後発接続で done を送ったらすぐ閉じる (購読者リストには載せない)
    setTimeout(() => raw.end(), 50);
    return () => {};
  }

  const heartbeat = setInterval(() => {
    raw.write(`: keepalive\n\n`);
  }, 15000);

  const unsubscribe = () => {
    clearInterval(heartbeat);
    set!.delete(sub);
    if (set!.size === 0) subscribers.delete(generationId);
  };

  reply.raw.on("close", unsubscribe);
  return unsubscribe;
}

export function push(generationId: string, event: SseEvent): void {
  const set = subscribers.get(generationId);
  if (set && set.size > 0) {
    for (const sub of set) write(sub.raw, event);
  } else {
    // まだ購読者がいなければバッファ
    let buf = buffered.get(generationId);
    if (!buf) {
      buf = [];
      buffered.set(generationId, buf);
    }
    buf.push(event);
    if (buf.length > BUFFER_LIMIT) buf.shift();
  }

  if (event.type === "done") {
    // 既存購読者は短時間後に close (送信完了の余韻を残す)
    setTimeout(() => {
      const s = subscribers.get(generationId);
      if (s) {
        for (const sub of s) sub.raw.end();
        subscribers.delete(generationId);
      }
    }, 100);
    // バッファは後発の購読者のために 60 秒保持してから破棄
    setTimeout(() => buffered.delete(generationId), 60_000);
  }
}

function write(raw: NodeJS.WritableStream, event: SseEvent): void {
  raw.write(`event: ${event.type}\n`);
  raw.write(`data: ${JSON.stringify(event)}\n\n`);
}
