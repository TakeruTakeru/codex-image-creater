export type ImageStatus = "pending" | "generating" | "complete" | "failed";

export interface ThreadRow {
  id: string;
  codex_thread_id: string | null;
  name: string;
  created_at: number;
  archived_at: number | null;
  use_case: string | null;
}

export interface GenerationRow {
  id: string;
  thread_id: string;
  parent_generation_id: string | null;
  parent_image_id: string | null;
  user_prompt: string;
  variants_json: string;
  selected_image_id: string | null;
  created_at: number;
}

export interface ImageRow {
  id: string;
  generation_id: string;
  idx: number;
  path: string | null;
  width: number | null;
  height: number | null;
  status: ImageStatus;
  error: string | null;
  created_at: number;
}

export interface UploadRow {
  id: string;
  thread_id: string | null;
  path: string;
  created_at: number;
}

export type SseEvent =
  | { type: "started"; imageId: string; idx: number }
  | { type: "progress"; imageId: string; idx: number; message: string }
  | { type: "complete"; imageId: string; idx: number }
  | { type: "error"; imageId: string; idx: number; message: string }
  | { type: "threadRenamed"; threadId: string; name: string }
  | { type: "done"; generationId: string };
