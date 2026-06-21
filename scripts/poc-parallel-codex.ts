// PoC: codex app-server で 2 thread を同時に turn/start したとき、
// 本当に並列で画像生成が走るか (= item/started イベントが thread をまたいで時間的に交錯するか) を確認する。
//
// 使い方:  npx tsx scripts/poc-parallel-codex.ts
//
// 判定基準:
//   - thread A の最初の item/started から最後の item/completed までの区間に、
//     thread B の item/started が 1 つでも入っていれば「並列で動いている」
//   - もし thread A が全完了してから thread B が始まるようなら「直列化されている」

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";

const IMAGES_PER_THREAD = 2;
const DEV_INSTRUCTIONS = `You have an image generation tool called image_gen. When the user asks for N images, call image_gen exactly N times. Each call should produce a distinct variation. Do not ask follow-up questions.`;

type AnyMsg = Record<string, any>;

class Rpc {
  private proc: ChildProcessWithoutNullStreams;
  private buffer = "";
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  public onNotification: (method: string, params: any) => void = () => {};

  constructor() {
    this.proc = spawn("codex", ["app-server", "--listen", "stdio://"], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.proc.stdout.setEncoding("utf8");
    this.proc.stdout.on("data", (chunk: string) => this.onStdout(chunk));
    this.proc.stderr.on("data", (b: Buffer) => {
      const s = b.toString().trim();
      if (s) process.stderr.write(`[codex.err] ${s}\n`);
    });
    this.proc.on("exit", (code) => {
      process.stderr.write(`[codex] exited code=${code}\n`);
    });
  }

  private onStdout(chunk: string): void {
    this.buffer += chunk;
    let idx: number;
    while ((idx = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, idx).trim();
      this.buffer = this.buffer.slice(idx + 1);
      if (!line) continue;
      let msg: AnyMsg;
      try {
        msg = JSON.parse(line);
      } catch (e) {
        process.stderr.write(`[codex.parse] ${(e as Error).message}: ${line.slice(0, 200)}\n`);
        continue;
      }
      if (msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined)) {
        const p = this.pending.get(msg.id);
        if (!p) continue;
        this.pending.delete(msg.id);
        if (msg.error) p.reject(new Error(msg.error.message ?? "rpc error"));
        else p.resolve(msg.result);
      } else if (msg.method && msg.id === undefined) {
        this.onNotification(msg.method, msg.params);
      }
    }
  }

  request<T = any>(method: string, params: any): Promise<T> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  shutdown(): void {
    this.proc.stdin.end();
    this.proc.kill("SIGTERM");
  }
}

interface TimelineEvent {
  t: number; // ms since start
  thread: "A" | "B";
  kind: "turn_start_sent" | "item_started" | "item_completed" | "turn_completed" | "agent_message";
  detail?: string;
}

async function main(): Promise<void> {
  const rpc = new Rpc();
  const startNs = process.hrtime.bigint();
  const t = (): number => Number(process.hrtime.bigint() - startNs) / 1_000_000;
  const timeline: TimelineEvent[] = [];
  const log = (ev: TimelineEvent): void => {
    timeline.push(ev);
    const pad = (n: number, w = 6): string => n.toFixed(0).padStart(w, " ");
    process.stdout.write(`[+${pad(ev.t)}ms] ${ev.thread} ${ev.kind}${ev.detail ? ` — ${ev.detail}` : ""}\n`);
  };

  const turnDone: Record<"A" | "B", ((status: string) => void) | null> = { A: null, B: null };
  const threadLabel = new Map<string, "A" | "B">();

  rpc.onNotification = (method, params) => {
    const tid: string | undefined = params?.threadId;
    const label = tid ? threadLabel.get(tid) : undefined;
    if (!label) return;
    if (method === "item/started") {
      const item = params?.item;
      if (item?.type === "imageGeneration") {
        log({ t: t(), thread: label, kind: "item_started", detail: `id=${item.id}` });
      }
      return;
    }
    if (method === "item/completed") {
      const item = params?.item;
      if (item?.type === "imageGeneration") {
        log({ t: t(), thread: label, kind: "item_completed", detail: `id=${item.id} status=${item.status}` });
      } else if (item?.type === "agentMessage" && typeof item.text === "string") {
        log({ t: t(), thread: label, kind: "agent_message", detail: item.text.slice(0, 60) });
      }
      return;
    }
    if (method === "turn/completed") {
      const status = params?.turn?.status ?? "unknown";
      log({ t: t(), thread: label, kind: "turn_completed", detail: `status=${status}` });
      turnDone[label]?.(status);
    }
  };

  process.stdout.write("→ initialize\n");
  await rpc.request("initialize", { clientInfo: { name: "poc-parallel", version: "0.0.1" } });

  process.stdout.write("→ thread/start x2\n");
  const [resA, resB] = await Promise.all([
    rpc.request("thread/start", {
      developerInstructions: DEV_INSTRUCTIONS,
      sandbox: "read-only",
      approvalPolicy: "never",
    }),
    rpc.request("thread/start", {
      developerInstructions: DEV_INSTRUCTIONS,
      sandbox: "read-only",
      approvalPolicy: "never",
    }),
  ]);
  const idA: string = resA.thread.id;
  const idB: string = resB.thread.id;
  threadLabel.set(idA, "A");
  threadLabel.set(idB, "B");
  process.stdout.write(`   A=${idA}\n   B=${idB}\n`);

  const promptText = `Generate exactly ${IMAGES_PER_THREAD} distinct images of a simple geometric shape on a solid background. Use the image_gen tool ${IMAGES_PER_THREAD} times.`;

  const runTurn = (label: "A" | "B", threadId: string): Promise<string> =>
    new Promise<string>((resolve) => {
      turnDone[label] = resolve;
      log({ t: t(), thread: label, kind: "turn_start_sent" });
      rpc
        .request("turn/start", {
          threadId,
          input: [{ type: "text", text: promptText }],
        })
        .catch((e) => {
          log({ t: t(), thread: label, kind: "turn_completed", detail: `error=${e.message}` });
          resolve("error");
        });
    });

  process.stdout.write("→ turn/start x2 (並列)\n");
  const [statusA, statusB] = await Promise.all([runTurn("A", idA), runTurn("B", idB)]);
  process.stdout.write(`✓ A status=${statusA}, B status=${statusB}\n\n`);

  // 判定
  const startedA = timeline.filter((e) => e.thread === "A" && e.kind === "item_started");
  const startedB = timeline.filter((e) => e.thread === "B" && e.kind === "item_started");
  const completedA = timeline.filter((e) => e.thread === "A" && e.kind === "item_completed");
  const completedB = timeline.filter((e) => e.thread === "B" && e.kind === "item_completed");

  process.stdout.write("===== 判定 =====\n");
  process.stdout.write(`A: ${startedA.length} started, ${completedA.length} completed\n`);
  process.stdout.write(`B: ${startedB.length} started, ${completedB.length} completed\n`);

  if (startedA.length === 0 || startedB.length === 0) {
    process.stdout.write("⚠️  どちらかが画像を 1 枚も生成していない。判定不能。\n");
  } else {
    const aRange = { start: startedA[0].t, end: completedA[completedA.length - 1]?.t ?? startedA[startedA.length - 1].t };
    const bRange = { start: startedB[0].t, end: completedB[completedB.length - 1]?.t ?? startedB[startedB.length - 1].t };
    process.stdout.write(`A 活動区間: ${aRange.start.toFixed(0)} → ${aRange.end.toFixed(0)} ms\n`);
    process.stdout.write(`B 活動区間: ${bRange.start.toFixed(0)} → ${bRange.end.toFixed(0)} ms\n`);

    const overlap = Math.max(0, Math.min(aRange.end, bRange.end) - Math.max(aRange.start, bRange.start));
    process.stdout.write(`重なり: ${overlap.toFixed(0)} ms\n`);
    if (overlap > 1000) {
      process.stdout.write("✅ 並列で動いている (活動区間が 1 秒以上重なっている)\n");
    } else {
      process.stdout.write("❌ 直列化されている (活動区間がほぼ重ならない)\n");
    }
  }

  rpc.shutdown();
}

main().catch((e) => {
  process.stderr.write(`fatal: ${e.message}\n${e.stack ?? ""}\n`);
  process.exit(1);
});
