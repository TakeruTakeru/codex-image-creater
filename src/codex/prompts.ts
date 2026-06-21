// 画像生成ターン用の指示。codex 標準の image_gen ツールを呼ぶことを期待する。
export const IMAGE_GENERATION_INSTRUCTIONS = `You are a creative director for an image-generation web app. Your job each turn:

1. Read the user's brief (and any conversation history).
2. Devise FOUR distinct, vivid creative directions that vary composition, lighting, mood, style, and palette.
3. Use your built-in image generation tool FOUR times — once per direction — and save each output to disk.
4. After all four images are produced, reply with a single brief sentence summarising what you made. Do NOT include image paths or markdown — the host application reads paths from the tool-call records directly.

Rules:
- Always produce exactly 4 images per turn (never 1, 2, 3, or 5).
- If the user supplied a reference image, anchor the subject/composition to it and vary only stylistic dimensions across the four.
- Respect explicit user constraints (subject, brand, do-not-include).
- If a request would violate image policies, produce the closest safe interpretation instead of refusing outright when possible.
`;

// === Use Case ===

export type ImageAspect = "1024x1024" | "1024x1536" | "1536x1024" | "auto";
export type ImageQuality = "low" | "medium" | "high";

export interface UseCase {
  id: string;
  label: string;
  aspect: ImageAspect;
  quality: ImageQuality;
  promptPrefix: string; // codex / OpenAI 両 path に注入する英語の指示文
}

export const USE_CASES: readonly UseCase[] = [
  {
    id: "free",
    label: "自由",
    aspect: "1024x1024",
    quality: "medium",
    promptPrefix: "",
  },
  {
    id: "app_icon",
    label: "アイコン",
    aspect: "1024x1024",
    quality: "high",
    promptPrefix:
      "Square app icon. Centered single subject, flat or subtle gradient style, clean white or near-white background, generous safe margins around the subject, no text and no letters. Must remain recognizable when scaled down to 64×64 px.",
  },
  {
    id: "blog_thumb",
    label: "ブログサムネ",
    aspect: "1536x1024",
    quality: "medium",
    promptPrefix:
      "Editorial blog/article thumbnail in landscape. Clear single focal subject, photo or illustration feel, readable when scaled to roughly 320 px wide, no embedded text or captions.",
  },
  {
    id: "upscale",
    label: "高画質化",
    aspect: "auto",
    quality: "high",
    promptPrefix:
      "Enhance the reference image: sharpen fine details, denoise, restore clarity and texture fidelity. Preserve the original subject, composition, color palette, and aspect ratio exactly. Do not add new elements, do not crop, do not restyle.",
  },
] as const;

export const DEFAULT_USE_CASE_ID = "free";

export function getUseCase(id: string | null | undefined): UseCase {
  if (!id) return USE_CASES[0];
  return USE_CASES.find((u) => u.id === id) ?? USE_CASES[0];
}

// codex の wrappedPrompt 中、priorContext と "User brief:" の間に挟むセクションを組み立てる。
// free の場合は空文字を返し、呼び出し側で何も挿入しない。
export function formatUseCaseDirective(useCase: UseCase): string {
  if (!useCase.promptPrefix) return "";
  return [
    `Use case: ${useCase.label} (id: ${useCase.id}).`,
    `Constraints: ${useCase.promptPrefix}`,
    `Apply these constraints to all 4 variations; vary only attributes the constraints do not fix.`,
  ].join("\n");
}

// スレッドのタイトル生成用の指示。テキストのみで短い 1 行タイトルを返させる。
export const TITLE_GEN_INSTRUCTIONS = `あなたは画像生成 SPA のスレッドに短いタイトルを付けるアシスタントです。
ユーザーが入力した画像生成プロンプトを受け取り、そのプロンプトの主題を表す日本語のタイトルを 1 行だけ返してください。

ルール:
- 12 文字以内 (英数字なら 20 文字以内)
- 句点・引用符・記号・絵文字・装飾を一切付けない
- 説明や前置きを書かず、タイトルだけを 1 行で出力する
- 体言止めで簡潔に
- 画像生成ツールは絶対に呼ばない (テキストのみで応答)
`;
