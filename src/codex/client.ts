import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { config } from "../config.js";
import {
  IMAGE_GENERATION_INSTRUCTIONS,
  SINGLE_IMAGE_INSTRUCTIONS,
  TITLE_GEN_INSTRUCTIONS,
} from "./prompts.js";

// 軽量な JSON-RPC over stdio クライアント。codex app-server は 1 行 1 JSON のフレーミング。

type JsonRpcId = number | string;

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
}

interface TurnResult {
  finalText: string | null;
  status: string;
  error?: string;
  imageItems: ImageGenerationItem[];
}

export interface ImageGenerationItem {
  id: string;
  status: string;
  result: string;
  savedPath: string | null;
  revisedPrompt: string | null;
}

export interface TurnObserver {
  onImageStarted?: (item: ImageGenerationItem) => void;
  onImageCompleted?: (item: ImageGenerationItem) => void;
  onAgentMessage?: (text: string) => void;
}

class CodexClient {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private nextId = 1;
  private pending = new Map<JsonRpcId, PendingRequest>();
  private buffer = "";
  private turnWaiters = new Map<string, (result: TurnResult) => void>();
  // item/completed で流れてくる完成 item を thread 単位で蓄積
  private itemBuckets = new Map<string, ImageGenerationItem[]>();
  private agentTexts = new Map<string, string>();
  // turn 実行中の observer
  private observers = new Map<string, TurnObserver>();
  private startupError: Error | null = null;
  private initialized = false;
  private initializingPromise: Promise<void> | null = null;

  async ensureStarted(): Promise<void> {
    if (this.initialized) return;
    if (this.initializingPromise) return this.initializingPromise;
    this.initializingPromise = this.start();
    try {
      await this.initializingPromise;
    } finally {
      this.initializingPromise = null;
    }
  }

  private async start(): Promise<void> {
    this.proc = spawn("codex", ["app-server", "--listen", "stdio://"], {
      stdio: ["pipe", "pipe", "pipe"],
    });

    this.proc.on("error", (err) => {
      this.startupError = err;
      this.failAllPending(err);
    });
    this.proc.on("exit", (code) => {
      const err = new Error(`codex app-server exited (code=${code})`);
      this.startupError = err;
      this.failAllPending(err);
      this.proc = null;
      this.initialized = false;
    });
    this.proc.stdout.setEncoding("utf8");
    this.proc.stdout.on("data", (chunk: string) => this.onStdout(chunk));
    this.proc.stderr.on("data", (chunk: Buffer) => {
      // 騒がしくならない程度に。本番では debug ログに落とす想定。
      const s = chunk.toString();
      if (s.trim()) console.error(`[codex] ${s.trim()}`);
    });

    // initialize ハンドシェイク
    await this.request("initialize", {
      clientInfo: { name: "codex-image-creater", version: "0.1.0" },
    });
    this.initialized = true;
  }

  private onStdout(chunk: string): void {
    this.buffer += chunk;
    let idx: number;
    while ((idx = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, idx).trim();
      this.buffer = this.buffer.slice(idx + 1);
      if (!line) continue;
      try {
        const msg = JSON.parse(line);
        this.handleMessage(msg);
      } catch (err) {
        console.error(`[codex] parse error: ${(err as Error).message}; line=${line.slice(0, 200)}`);
      }
    }
  }

  private handleMessage(msg: any): void {
    if (msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined)) {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (msg.error) p.reject(new Error(`codex error: ${msg.error.message ?? "unknown"}`));
      else p.resolve(msg.result);
      return;
    }
    if (msg.method && msg.id === undefined) {
      this.handleNotification(msg.method, msg.params);
    }
  }

  private handleNotification(method: string, params: any): void {
    if (method === "item/started") {
      const threadId: string | undefined = params?.threadId;
      const item = params?.item;
      if (!threadId || !item) return;
      if (item.type === "imageGeneration") {
        const obs = this.observers.get(threadId);
        obs?.onImageStarted?.(toImageItem(item));
      }
      return;
    }
    if (method === "item/completed") {
      const threadId: string | undefined = params?.threadId;
      const item = params?.item;
      if (!threadId || !item) return;
      if (item.type === "imageGeneration") {
        const ig = toImageItem(item);
        let bucket = this.itemBuckets.get(threadId);
        if (!bucket) {
          bucket = [];
          this.itemBuckets.set(threadId, bucket);
        }
        bucket.push(ig);
        const obs = this.observers.get(threadId);
        obs?.onImageCompleted?.(ig);
      } else if (item.type === "agentMessage" && typeof item.text === "string") {
        this.agentTexts.set(threadId, item.text);
        const obs = this.observers.get(threadId);
        obs?.onAgentMessage?.(item.text);
      }
      return;
    }
    if (method === "turn/completed") {
      const threadId: string | undefined = params?.threadId;
      const turn = params?.turn;
      if (!threadId || !turn) return;
      const waiter = this.turnWaiters.get(threadId);
      if (!waiter) return;
      this.turnWaiters.delete(threadId);

      // item/completed で集まった物 + 念のため turn.items の同種を併合
      const fromBucket = this.itemBuckets.get(threadId) ?? [];
      const fromTurn = extractImageItems(turn);
      const merged = mergeImageItems(fromBucket, fromTurn);
      this.itemBuckets.delete(threadId);

      const finalText =
        extractFinalAgentText(turn) ?? this.agentTexts.get(threadId) ?? null;
      this.agentTexts.delete(threadId);

      waiter({
        finalText,
        status: turn.status ?? "unknown",
        error: turn.error?.message,
        imageItems: merged,
      });
    }
  }

  private failAllPending(err: Error): void {
    for (const [, p] of this.pending) p.reject(err);
    this.pending.clear();
    for (const [, w] of this.turnWaiters) {
      w({ finalText: null, status: "failed", error: err.message, imageItems: [] });
    }
    this.turnWaiters.clear();
  }

  private request<T = unknown>(method: string, params: unknown): Promise<T> {
    if (!this.proc) throw new Error("codex app-server not started");
    const id = this.nextId++;
    const payload = { jsonrpc: "2.0", id, method, params };
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      this.proc!.stdin.write(`${JSON.stringify(payload)}\n`);
    });
  }

  async startThread(): Promise<string> {
    await this.ensureStarted();
    const res = (await this.request("thread/start", {
      // baseInstructions だとデフォルトのツール案内まで消えるので developerInstructions を使う
      developerInstructions: IMAGE_GENERATION_INSTRUCTIONS,
      sandbox: "read-only",
      approvalPolicy: "never",
    })) as any;
    const threadId: string | undefined = res?.thread?.id;
    if (!threadId) throw new Error("thread/start returned no thread id");
    return threadId;
  }

  // 並列生成: 使い捨て codex thread を 1 本立てて、1 枚だけ生成させる。
  // 同じプロンプトでこの関数を 4 並列に呼ぶことで、4 thread が各 1 枚を同時生成する。
  // 戻り値の item が null の場合は「codex thread は完走したが image_gen を呼ばなかった」ケース
  // (rare だが variation hint を無視するなどで発生しうる)。
  async runSingleImageTurn(opts: {
    userPrompt: string;
    referenceLocalImagePath?: string;
    observer?: TurnObserver;
    priorContextText?: string;
    useCaseDirective?: string;
    variantHint?: string;
  }): Promise<{ item: ImageGenerationItem | null; threadId: string }> {
    await this.ensureStarted();

    // ephemeral thread を 1 本だけ起こす
    const res = (await this.request("thread/start", {
      developerInstructions: SINGLE_IMAGE_INSTRUCTIONS,
      sandbox: "read-only",
      approvalPolicy: "never",
    })) as any;
    const threadId: string | undefined = res?.thread?.id;
    if (!threadId) throw new Error("thread/start (single image) returned no thread id");

    const parts: string[] = [];
    if (opts.priorContextText) {
      parts.push(opts.priorContextText);
      parts.push("");
    }
    if (opts.useCaseDirective) {
      parts.push(opts.useCaseDirective);
      parts.push("");
    }
    if (opts.variantHint) {
      parts.push(`Variation hint for this thread (you are one of four parallel workers): ${opts.variantHint}`);
      parts.push("");
    }
    parts.push(`User brief: ${opts.userPrompt}`);
    parts.push("");
    parts.push("Produce EXACTLY ONE image now using your image generation tool.");
    const wrappedPrompt = parts.join("\n");

    const input: Array<Record<string, unknown>> = [{ type: "text", text: wrappedPrompt }];
    if (opts.referenceLocalImagePath) {
      input.push({ type: "localImage", path: opts.referenceLocalImagePath });
    }

    const result = await this.executeTurn(threadId, input, opts.observer);
    return { item: result.imageItems[0] ?? null, threadId };
  }

  // 使い捨ての codex スレッドを立てて、ユーザーのプロンプトから短いタイトルを生成する。
  // 画像生成スレッドとは別系統で動かすので、画像生成と並行して走らせて構わない。
  async runTitleTurn(userPrompt: string): Promise<string | null> {
    await this.ensureStarted();
    const res = (await this.request("thread/start", {
      developerInstructions: TITLE_GEN_INSTRUCTIONS,
      sandbox: "read-only",
      approvalPolicy: "never",
    })) as any;
    const threadId: string | undefined = res?.thread?.id;
    if (!threadId) throw new Error("thread/start (title) returned no thread id");
    const input: Array<Record<string, unknown>> = [{ type: "text", text: userPrompt }];
    const result = await this.executeTurn(threadId, input);
    return result.finalText;
  }

  // codex agent に 4 枚の画像生成を依頼し、turn 完了時の imageGenerationThreadItem を返す。
  // codex 側でスレッドが失われていた場合 (server 再起動など) は新規 thread を立て直す。
  // priorContextText: 過去 turn の brief / 選択 variant を要約したテキスト。
  //   - 同一 codex thread が生きていれば冗長だが、選択を明示できるので応答が安定する
  //   - codex thread を作り直したケースでは、これが唯一の履歴ソースになる
  // useCaseDirective: スレッドのユースケース (アイコン / ブログサムネ等) に基づく
  //   制約指示。free の場合は空文字を渡せば従来挙動 (何も注入しない) になる。
  async runImageGenerationTurn(
    threadId: string,
    userPrompt: string,
    referenceLocalImagePath?: string,
    observer?: TurnObserver,
    priorContextText?: string,
    useCaseDirective?: string,
  ): Promise<{ items: ImageGenerationItem[]; threadId: string }> {
    await this.ensureStarted();

    const parts: string[] = [];
    if (priorContextText) {
      parts.push(priorContextText);
      parts.push("");
    }
    if (useCaseDirective) {
      parts.push(useCaseDirective);
      parts.push("");
    }
    // 参照画像 + 過去文脈の組み合わせは「テイスト参考」のことが多いが、確定はできない。
    // baseline instructions の Reference image policy をその場で再喚起してダメ押しする。
    if (referenceLocalImagePath && priorContextText) {
      parts.push(
        "A reference image is attached. Apply the Reference image policy: decide STYLE vs SUBJECT from the brief and the prior conversation. If STYLE, keep the composition from the prior conversation and apply only the reference's visual treatment; do NOT copy its subject. If SUBJECT, anchor composition to the reference and vary only stylistic dimensions.",
      );
      parts.push("");
    }
    parts.push(`User brief: ${userPrompt}`);
    parts.push("");
    parts.push("Produce exactly 4 distinct images now using your image generation tool.");
    const wrappedPrompt = parts.join("\n");
    const input: Array<Record<string, unknown>> = [{ type: "text", text: wrappedPrompt }];
    if (referenceLocalImagePath) {
      input.push({ type: "localImage", path: referenceLocalImagePath });
    }

    let activeThreadId = threadId;
    try {
      const result = await this.executeTurn(activeThreadId, input, observer);
      return { items: result.imageItems, threadId: activeThreadId };
    } catch (err) {
      if (isThreadNotFoundError(err)) {
        activeThreadId = await this.startThread();
        const retry = await this.executeTurn(activeThreadId, input, observer);
        return { items: retry.imageItems, threadId: activeThreadId };
      }
      throw err;
    }
  }

  private async executeTurn(
    threadId: string,
    input: Array<Record<string, unknown>>,
    observer?: TurnObserver,
  ): Promise<TurnResult> {
    const turnPromise = new Promise<TurnResult>((resolve) => {
      this.turnWaiters.set(threadId, resolve);
    });
    if (observer) this.observers.set(threadId, observer);
    try {
      await this.request("turn/start", { threadId, input });
    } catch (err) {
      this.turnWaiters.delete(threadId);
      this.observers.delete(threadId);
      throw err;
    }
    try {
      const result = await turnPromise;
      if (result.status !== "completed") {
        throw new Error(`codex turn ${result.status}: ${result.error ?? "no detail"}`);
      }
      return result;
    } finally {
      this.observers.delete(threadId);
    }
  }

  shutdown(): void {
    if (this.proc) {
      this.proc.stdin.end();
      this.proc.kill("SIGTERM");
      this.proc = null;
    }
  }
}

function extractFinalAgentText(turn: any): string | null {
  const items: any[] = Array.isArray(turn?.items) ? turn.items : [];
  // final_answer フェーズを優先、なければ最後の agentMessage
  let lastAgent: string | null = null;
  for (const it of items) {
    if (it?.type === "agentMessage" && typeof it?.text === "string") {
      lastAgent = it.text;
      if (it.phase === "final_answer") return it.text;
    }
  }
  return lastAgent;
}

function toImageItem(item: any): ImageGenerationItem {
  return {
    id: String(item.id ?? ""),
    status: String(item.status ?? ""),
    result: String(item.result ?? ""),
    savedPath: typeof item.savedPath === "string" ? item.savedPath : null,
    revisedPrompt: typeof item.revisedPrompt === "string" ? item.revisedPrompt : null,
  };
}

function extractImageItems(turn: any): ImageGenerationItem[] {
  const items: any[] = Array.isArray(turn?.items) ? turn.items : [];
  const out: ImageGenerationItem[] = [];
  for (const it of items) {
    if (it?.type !== "imageGeneration") continue;
    out.push({
      id: String(it.id ?? ""),
      status: String(it.status ?? ""),
      result: String(it.result ?? ""),
      savedPath: typeof it.savedPath === "string" ? it.savedPath : null,
      revisedPrompt: typeof it.revisedPrompt === "string" ? it.revisedPrompt : null,
    });
  }
  return out;
}

function isThreadNotFoundError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return /thread not found/i.test(err.message);
}

function mergeImageItems(
  a: ImageGenerationItem[],
  b: ImageGenerationItem[],
): ImageGenerationItem[] {
  const seen = new Map<string, ImageGenerationItem>();
  for (const it of [...a, ...b]) {
    const key = it.id || `${it.savedPath}|${it.result}`;
    if (!seen.has(key)) seen.set(key, it);
  }
  return Array.from(seen.values());
}

// シングルトン
let instance: CodexClient | null = null;
export function getCodexClient(): CodexClient | null {
  if (!config.codexEnabled) return null;
  if (!instance) instance = new CodexClient();
  return instance;
}

export function shutdownCodex(): void {
  instance?.shutdown();
  instance = null;
}
