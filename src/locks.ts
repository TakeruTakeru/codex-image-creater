// スレッド単位の "実行中ターン" ロック。同じスレッドで生成中に再 Generate を弾く。

const active = new Set<string>();

export function tryAcquire(threadId: string): boolean {
  if (active.has(threadId)) return false;
  active.add(threadId);
  return true;
}

export function release(threadId: string): void {
  active.delete(threadId);
}

export function isActive(threadId: string): boolean {
  return active.has(threadId);
}
