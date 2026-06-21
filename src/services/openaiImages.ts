import OpenAI from "openai";
import fs from "node:fs";
import { toFile } from "openai/uploads";
import { config } from "../config.js";
import type { ImageAspect, ImageQuality } from "../codex/prompts.js";

const client = new OpenAI({ apiKey: config.openaiApiKey });

interface GenerateOpts {
  prompt: string;
  referencePngPath?: string | null;
  size?: ImageAspect;
  quality?: ImageQuality;
}

interface GenerateResult {
  b64: string;
  width?: number;
  height?: number;
}

const MAX_ATTEMPTS = 3;

export async function generateImage(opts: GenerateOpts): Promise<GenerateResult> {
  if (!config.openaiApiKey) {
    throw new Error("OPENAI_API_KEY not configured");
  }

  let attempt = 0;
  let lastErr: unknown;
  while (attempt < MAX_ATTEMPTS) {
    attempt++;
    try {
      return await callOnce(opts);
    } catch (err) {
      lastErr = err;
      if (!isRetryable(err) || attempt >= MAX_ATTEMPTS) break;
      const backoffMs = 500 * Math.pow(2, attempt - 1) + Math.floor(Math.random() * 250);
      await new Promise((r) => setTimeout(r, backoffMs));
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

async function callOnce(opts: GenerateOpts): Promise<GenerateResult> {
  const size = (opts.size ?? config.imageSize) as ImageAspect;
  const quality = opts.quality ?? config.imageQuality;
  const params = {
    model: config.imageModel,
    prompt: opts.prompt,
    n: 1,
    size,
    quality,
  };

  let res: Awaited<ReturnType<typeof client.images.generate>>;
  if (opts.referencePngPath) {
    const stream = fs.createReadStream(opts.referencePngPath);
    const file = await toFile(stream, "reference.png", { type: "image/png" });
    res = (await client.images.edit({ ...params, image: file })) as any;
  } else {
    res = (await client.images.generate(params)) as any;
  }

  const data = res?.data?.[0];
  const b64 = (data as { b64_json?: string } | undefined)?.b64_json;
  if (!b64) throw new Error("OpenAI returned no b64_json");
  return { b64 };
}

function isRetryable(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  // openai SDK は status を持つ
  const status = (err as Error & { status?: number }).status;
  if (status === 429) return true;
  if (status && status >= 500 && status < 600) return true;
  // ネットワーク系の Node エラー
  const code = (err as Error & { code?: string }).code;
  if (code && ["ECONNRESET", "ETIMEDOUT", "ENOTFOUND", "EAI_AGAIN"].includes(code)) return true;
  return false;
}
