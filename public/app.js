// codex-image-creater frontend (vanilla, no build step)

// サーバー側 USE_CASES と id を合わせること (src/codex/prompts.ts)。
// フロントは id/label のみ持つ (prompt 本体はサーバー)。
const USE_CASES = [
  { id: "free", label: "自由" },
  { id: "app_icon", label: "アイコン" },
  { id: "blog_thumb", label: "ブログサムネ" },
  { id: "upscale", label: "高画質化" },
];
const USE_CASE_STORAGE_KEY = "useCaseId";

const state = {
  threads: [],
  activeThreadId: null,
  activeThread: null,
  referenceUpload: null, // {id, url}
  generatingByThread: new Set(),
  progress: new Map(), // generationId -> {started, completed, failed, total, lastStatus}
  // 現在の picker 選択値。スレッドが locked ならそのスレッドの useCaseId、
  // 未 lock なら前回値 (localStorage) もしくは "free"
  useCaseId: localStorage.getItem("useCaseId") || "free",
};

const el = {
  threadList: document.getElementById("thread-list"),
  threadView: document.getElementById("thread-view"),
  threadName: document.getElementById("thread-name"),
  emptyState: document.getElementById("empty-state"),
  generations: document.getElementById("generations"),
  promptInput: document.getElementById("prompt-input"),
  generateBtn: document.getElementById("generate-btn"),
  composeForm: document.getElementById("compose"),
  uploadInput: document.getElementById("upload-input"),
  referencePreview: document.getElementById("reference-preview"),
  referenceImg: document.getElementById("reference-img"),
  clearReference: document.getElementById("clear-reference"),
  archiveBtn: document.getElementById("archive-thread"),
  deleteBtn: document.getElementById("delete-thread"),
  newThreadBtn: document.getElementById("new-thread"),
  codexStatus: document.getElementById("codex-status"),
  genTemplate: document.getElementById("generation-template"),
  lightbox: document.getElementById("lightbox"),
  lightboxImg: document.getElementById("lightbox-img"),
  lightboxClose: document.getElementById("lightbox-close"),
  sidebarResizer: document.getElementById("sidebar-resizer"),
  useCasePicker: document.getElementById("use-case-picker"),
};

// ---------- Sidebar resize ----------

const SIDEBAR_WIDTH_KEY = "sidebarWidth";

function readSidebarBounds() {
  const styles = getComputedStyle(document.documentElement);
  const min = parseFloat(styles.getPropertyValue("--sidebar-min")) || 200;
  const max = parseFloat(styles.getPropertyValue("--sidebar-max")) || 560;
  return { min, max };
}

function applySidebarWidth(px) {
  const { min, max } = readSidebarBounds();
  const clamped = Math.max(min, Math.min(max, px));
  document.documentElement.style.setProperty("--sidebar-width", `${clamped}px`);
  return clamped;
}

function initSidebarResizer() {
  const saved = parseFloat(localStorage.getItem(SIDEBAR_WIDTH_KEY) || "");
  if (Number.isFinite(saved)) applySidebarWidth(saved);

  const resizer = el.sidebarResizer;
  let active = false;

  const onMove = (e) => {
    if (!active) return;
    const w = applySidebarWidth(e.clientX);
    e.preventDefault();
    // store last applied for pointerup persistence
    resizer.dataset.lastWidth = String(w);
  };
  const onUp = (e) => {
    if (!active) return;
    active = false;
    document.body.classList.remove("resizing");
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", onUp);
    try {
      resizer.releasePointerCapture(e.pointerId);
    } catch {}
    const w = parseFloat(resizer.dataset.lastWidth || "");
    if (Number.isFinite(w)) localStorage.setItem(SIDEBAR_WIDTH_KEY, String(Math.round(w)));
  };

  resizer.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    active = true;
    document.body.classList.add("resizing");
    try {
      resizer.setPointerCapture(e.pointerId);
    } catch {}
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    e.preventDefault();
  });

  resizer.addEventListener("dblclick", () => {
    applySidebarWidth(280);
    localStorage.setItem(SIDEBAR_WIDTH_KEY, "280");
  });

  resizer.addEventListener("keydown", (e) => {
    const step = e.shiftKey ? 32 : 8;
    const cur = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--sidebar-width")) || 280;
    let next = cur;
    if (e.key === "ArrowLeft") next = cur - step;
    else if (e.key === "ArrowRight") next = cur + step;
    else return;
    e.preventDefault();
    const w = applySidebarWidth(next);
    localStorage.setItem(SIDEBAR_WIDTH_KEY, String(Math.round(w)));
  });
}

initSidebarResizer();

// ---------- API ----------

async function api(method, path, body) {
  const opts = { method, headers: {} };
  if (body !== undefined) {
    opts.headers["Content-Type"] = "application/json";
    opts.body = JSON.stringify(body);
  }
  const r = await fetch(path, opts);
  const text = await r.text();
  const data = text ? JSON.parse(text) : {};
  if (!r.ok) throw Object.assign(new Error(data.error || r.statusText), { status: r.status, data });
  return data;
}

async function apiUpload(file) {
  const fd = new FormData();
  fd.append("file", file);
  const r = await fetch("/api/uploads", { method: "POST", body: fd });
  const data = await r.json();
  if (!r.ok) throw Object.assign(new Error(data.error || r.statusText), { status: r.status });
  return data;
}

// ---------- thread list ----------

async function loadThreads() {
  state.threads = await api("GET", "/api/threads");
  renderThreadList();
}

function renderThreadList() {
  el.threadList.innerHTML = "";
  for (const t of state.threads) {
    const btn = document.createElement("button");
    btn.className = "thread-item" + (t.id === state.activeThreadId ? " active" : "");
    btn.type = "button";
    btn.innerHTML = `<span class="thread-name">${escapeHtml(t.name)}</span><span class="thread-time">${formatTime(t.createdAt)}</span>`;
    btn.addEventListener("click", () => selectThread(t.id));
    el.threadList.appendChild(btn);
  }
  el.codexStatus.classList.add(state.threads.some((t) => t.codexThreadId) ? "ok" : "warn");
  el.codexStatus.textContent = state.threads.some((t) => t.codexThreadId)
    ? "codex 接続"
    : "codex 未接続 (fallback)";
}

async function createThread() {
  const t = await api("POST", "/api/threads", {});
  state.threads.unshift(t);
  renderThreadList();
  selectThread(t.id);
}

async function selectThread(id) {
  state.activeThreadId = id;
  renderThreadList();
  const detail = await api("GET", `/api/threads/${id}`);
  state.activeThread = detail;
  renderThread(detail);
  el.threadView.classList.remove("hidden");
  el.emptyState.classList.add("hidden");
  // 進行中のものがあれば SSE を貼り直す
  for (const g of detail.generations) {
    if (g.images.some((i) => i.status === "pending")) {
      attachSse(g.id);
    }
  }
}

async function archiveActiveThread() {
  if (!state.activeThreadId) return;
  if (!confirm("このスレッドをアーカイブしますか?")) return;
  await api("POST", `/api/threads/${state.activeThreadId}/archive`);
  state.activeThreadId = null;
  state.activeThread = null;
  el.threadView.classList.add("hidden");
  el.emptyState.classList.remove("hidden");
  await loadThreads();
}

async function deleteActiveThread() {
  if (!state.activeThreadId) return;
  const name = state.activeThread?.name ?? "このスレッド";
  if (!confirm(`「${name}」を破棄します。生成画像も含めて完全に削除され、復元できません。よろしいですか?`)) {
    return;
  }
  try {
    await api("DELETE", `/api/threads/${state.activeThreadId}`);
  } catch (err) {
    toast(err.message, true);
    return;
  }
  state.activeThreadId = null;
  state.activeThread = null;
  el.threadView.classList.add("hidden");
  el.emptyState.classList.remove("hidden");
  await loadThreads();
  toast("スレッドを破棄しました");
}

// ---------- thread view ----------

function renderThread(detail) {
  el.threadName.textContent = detail.name;
  el.generations.innerHTML = "";
  for (const g of detail.generations) {
    el.generations.appendChild(renderGeneration(g));
  }
  renderUseCasePicker();
  scrollToBottom();
}

// ユースケース picker を描画する。スレッドが locked (useCaseId が確定) なら
// その chip を選択 + 全 chip を disabled に。未 lock なら state.useCaseId を選択状態にする。
function renderUseCasePicker() {
  const picker = el.useCasePicker;
  if (!picker) return;
  const locked = state.activeThread?.useCaseId ?? null;
  const selected = locked ?? state.useCaseId;
  picker.dataset.locked = locked ? "true" : "false";
  picker.innerHTML = "";
  for (const uc of USE_CASES) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "use-case-chip";
    btn.setAttribute("role", "radio");
    btn.dataset.useCaseId = uc.id;
    btn.textContent = uc.label;
    btn.setAttribute("aria-checked", uc.id === selected ? "true" : "false");
    if (locked) btn.setAttribute("aria-disabled", "true");
    btn.addEventListener("click", () => {
      if (locked) return;
      state.useCaseId = uc.id;
      localStorage.setItem(USE_CASE_STORAGE_KEY, uc.id);
      renderUseCasePicker();
    });
    picker.appendChild(btn);
  }
  if (locked) {
    const hint = document.createElement("span");
    hint.className = "use-case-picker-hint";
    hint.textContent = "このスレッドの用途は確定済み";
    picker.appendChild(hint);
  }
}

function startThreadRename() {
  if (!state.activeThread) return;
  if (el.threadName.querySelector("input")) return;
  const current = state.activeThread.name;
  const input = document.createElement("input");
  input.type = "text";
  input.value = current;
  input.maxLength = 200;
  input.className = "thread-name-input";
  el.threadName.textContent = "";
  el.threadName.appendChild(input);
  input.focus();
  input.select();

  let done = false;
  const commit = async () => {
    if (done) return;
    done = true;
    const next = input.value.trim();
    if (!next || next === current) {
      el.threadName.textContent = current;
      return;
    }
    try {
      const updated = await api("PATCH", `/api/threads/${state.activeThreadId}`, { name: next });
      state.activeThread.name = updated.name;
      const idx = state.threads.findIndex((t) => t.id === state.activeThreadId);
      if (idx >= 0) state.threads[idx] = { ...state.threads[idx], name: updated.name };
      el.threadName.textContent = updated.name;
      renderThreadList();
    } catch (err) {
      toast(err.message, true);
      el.threadName.textContent = current;
    }
  };
  const cancel = () => {
    if (done) return;
    done = true;
    el.threadName.textContent = current;
  };

  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      input.blur();
    } else if (e.key === "Escape") {
      e.preventDefault();
      cancel();
    }
  });
  input.addEventListener("blur", commit);
}

function renderGeneration(g) {
  const tpl = el.genTemplate.content.cloneNode(true);
  const article = tpl.querySelector(".generation");
  article.dataset.generationId = g.id;
  tpl.querySelector(".gen-prompt").textContent = g.userPrompt;
  const meta = tpl.querySelector(".gen-meta");
  meta.textContent = new Date(g.createdAt).toLocaleString();

  // 参照元 (この gen が派生したもとの画像) をヘッダーに表示
  const parentRef = tpl.querySelector(".gen-parent-ref");
  if (g.parentImageId) {
    const url = `/api/images/${g.parentImageId}`;
    const thumb = tpl.querySelector(".gen-parent-thumb");
    thumb.src = url;
    thumb.addEventListener("click", () => openLightbox(url));
    parentRef.classList.remove("hidden");
  }

  // チップ初期化: g.images の状態から完成数 / 失敗数を集計
  const completed = g.images.filter((i) => i.status === "complete").length;
  const failed = g.images.filter((i) => i.status === "failed").length;
  const inProgress = completed + failed < 4;
  const chip = tpl.querySelector(".gen-progress");
  if (chip) {
    chip.textContent = `${completed}/4 完成${failed > 0 ? ` · ${failed} 失敗` : ""}`;
    chip.classList.add(inProgress ? "active" : "done");
  }
  // ライブ commentary は state.progress から復元 (再描画時に消えないように)
  const live = state.progress.get(g.id);
  if (live?.lastStatus) {
    tpl.querySelector(".gen-status").textContent = `“${live.lastStatus.slice(0, 200)}”`;
  }

  const tiles = tpl.querySelectorAll(".tile");
  for (let i = 0; i < 4; i++) {
    const img = g.images.find((x) => x.idx === i);
    renderTile(tiles[i], img, g);
  }
  return tpl;
}

function renderTile(tileEl, img, gen) {
  tileEl.classList.remove("loading", "generating", "failed", "complete", "disabled");
  tileEl.innerHTML = `<div class="tile-inner"></div>`;
  const idx = img?.idx ?? Number(tileEl.dataset.idx ?? 0);
  if (!img) {
    setTileState(tileEl, "pending", idx);
    return;
  }
  tileEl.dataset.imageId = img.id;
  if (img.status === "pending") {
    setTileState(tileEl, "pending", idx);
    return;
  }
  if (img.status === "generating") {
    setTileState(tileEl, "generating", idx);
    return;
  }
  if (img.status === "failed") {
    tileEl.classList.add("failed");
    tileEl.querySelector(".tile-inner").textContent = img.error ?? "生成失敗";
    return;
  }
  // complete
  const inner = tileEl.querySelector(".tile-inner");
  inner.innerHTML = "";
  const image = document.createElement("img");
  image.src = img.url;
  image.alt = "generated";
  image.loading = "lazy";
  image.addEventListener("click", (e) => {
    e.stopPropagation();
    openLightbox(img.url);
  });
  inner.appendChild(image);

  const actions = document.createElement("div");
  actions.className = "tile-actions";

  const dl = document.createElement("a");
  dl.className = "btn btn-sm";
  dl.href = img.downloadUrl;
  dl.textContent = "ダウンロード";
  dl.addEventListener("click", (e) => e.stopPropagation());
  actions.appendChild(dl);

  const isLatest = state.activeThread.generations[state.activeThread.generations.length - 1].id === gen.id;
  if (isLatest) {
    const select = document.createElement("button");
    select.className = "btn btn-sm btn-primary";
    select.type = "button";
    select.textContent = gen.selectedImageId === img.id ? "選択中" : "これで次へ";
    select.addEventListener("click", (e) => {
      e.stopPropagation();
      selectImage(gen.id, img.id);
    });
    actions.appendChild(select);
  } else {
    const restart = document.createElement("button");
    restart.className = "btn btn-sm btn-primary";
    restart.type = "button";
    restart.textContent = "ここからやり直す";
    restart.title = "この画像を参照にセットして、次のプロンプトを書きます";
    restart.addEventListener("click", (e) => {
      e.stopPropagation();
      restartFromImage(img.id);
    });
    actions.appendChild(restart);
  }
  tileEl.appendChild(actions);
}

async function selectImage(generationId, imageId) {
  await api("POST", `/api/generations/${generationId}/select`, { imageId });
  // 選択された画像をリファレンスにセットして次のターンに進む UX
  state.activeThread = await api("GET", `/api/threads/${state.activeThreadId}`);
  renderThread(state.activeThread);
  setReferenceFromImage(imageId);
  el.promptInput.focus();
}

function restartFromImage(imageId) {
  // 過去 generation の画像をリファレンスにセットして、新しいプロンプトで再出発する。
  // DB の選択状態 (selected_image_id) は触らない。
  setReferenceFromImage(imageId);
  el.promptInput.focus();
  el.promptInput.scrollIntoView({ behavior: "smooth", block: "end" });
  toast("この画像から続きを書けます");
}

// ---------- generation kickoff ----------

async function submitGenerate(e) {
  e.preventDefault();
  if (!state.activeThreadId) return;
  if (state.generatingByThread.has(state.activeThreadId)) return;

  const prompt = el.promptInput.value.trim();
  if (!prompt) return;

  const body = { prompt, useCaseId: state.useCaseId };
  if (state.referenceUpload) body.referenceUploadId = state.referenceUpload.id;
  else if (state.referenceImageId) body.referenceImageId = state.referenceImageId;

  el.generateBtn.disabled = true;
  state.generatingByThread.add(state.activeThreadId);
  try {
    const { generationId } = await api(
      "POST",
      `/api/threads/${state.activeThreadId}/generate`,
      body,
    );
    el.promptInput.value = "";
    clearReference();
    state.activeThread = await api("GET", `/api/threads/${state.activeThreadId}`);
    renderThread(state.activeThread);
    // スレッド側で use_case が lock されたので、サイドバーの該当スレッドにも反映しておく
    // (次回 selectThread で picker が disabled になる)
    const t = state.threads.find((x) => x.id === state.activeThreadId);
    if (t && !t.useCaseId && state.activeThread.useCaseId) {
      t.useCaseId = state.activeThread.useCaseId;
    }
    // タイトルは AI が非同期で付けるので、SSE の threadRenamed で反映される。
    attachSse(generationId);
  } catch (err) {
    toast(err.message, true);
  } finally {
    el.generateBtn.disabled = false;
    state.generatingByThread.delete(state.activeThreadId);
  }
}

function attachSse(generationId) {
  const es = new EventSource(`/api/events/${generationId}`);

  if (!state.progress.has(generationId)) {
    state.progress.set(generationId, {
      started: 0,
      completed: 0,
      failed: 0,
      total: 4,
      lastStatus: "",
    });
  }

  const refresh = async () => {
    state.activeThread = await api("GET", `/api/threads/${state.activeThreadId}`);
    renderThread(state.activeThread);
    // renderGeneration が g.images からチップを書くので、ここでは追加で commentary 行だけ復元
    renderStatusLine(generationId);
  };

  // タイルだけ即時反映 (再描画なし)
  const setTile = (idx, status) => {
    const genEl = document.querySelector(`[data-generation-id="${generationId}"]`);
    if (!genEl) return;
    const tile = genEl.querySelector(`.tile[data-idx="${idx}"]`);
    if (!tile) return;
    setTileState(tile, status, idx);
  };

  es.addEventListener("started", (e) => {
    const ev = JSON.parse(e.data);
    const p = state.progress.get(generationId);
    if (p) p.started = Math.max(p.started, ev.idx + 1);
    setTile(ev.idx, "generating");
    renderProgress(generationId);
  });
  es.addEventListener("progress", (e) => {
    const ev = JSON.parse(e.data);
    const p = state.progress.get(generationId);
    if (p) p.lastStatus = ev.message || "";
    renderProgress(generationId);
  });
  es.addEventListener("complete", (e) => {
    const ev = JSON.parse(e.data);
    const p = state.progress.get(generationId);
    if (p) p.completed += 1;
    refresh();
  });
  es.addEventListener("error", (e) => {
    try {
      JSON.parse(e.data);
      const p = state.progress.get(generationId);
      if (p) p.failed += 1;
    } catch {
      /* generic error event (e.g. connection); ignore */
    }
    refresh();
  });
  es.addEventListener("threadRenamed", (e) => {
    let ev;
    try { ev = JSON.parse(e.data); } catch { return; }
    if (!ev || !ev.name) return;
    // アクティブスレッドなら見出しを即更新
    if (state.activeThread && state.activeThread.id === ev.threadId) {
      state.activeThread.name = ev.name;
      el.threadName.textContent = ev.name;
    }
    // サイドバーの該当行も更新
    const t = state.threads.find((x) => x.id === ev.threadId);
    if (t) {
      t.name = ev.name;
      renderThreadList();
    }
  });
  es.addEventListener("done", () => {
    const p = state.progress.get(generationId);
    if (p) p.lastStatus = "";
    refresh();
    es.close();
  });
}

function setTileState(tileEl, status, idx) {
  tileEl.classList.remove("loading", "generating", "failed", "complete");
  const inner = tileEl.querySelector(".tile-inner") || tileEl;
  if (status === "pending") {
    tileEl.classList.add("loading");
    inner.innerHTML = `<span class="tile-label">待機中</span><span class="tile-sublabel">${idx + 1}/4</span>`;
  } else if (status === "generating") {
    tileEl.classList.add("generating");
    inner.innerHTML = `<span class="tile-label">生成中…</span><span class="tile-sublabel">${idx + 1}/4</span>`;
  }
}

function renderProgress(generationId) {
  // started/progress 受信時の即時更新用 (full refresh は走らない)
  const p = state.progress.get(generationId);
  const genEl = document.querySelector(`[data-generation-id="${generationId}"]`);
  if (!p || !genEl) return;

  const chip = genEl.querySelector(".gen-progress");
  if (chip) {
    chip.classList.remove("active", "done");
    const inProgress = p.completed + p.failed < p.total;
    chip.textContent = `${p.completed}/${p.total} 完成${p.failed > 0 ? ` · ${p.failed} 失敗` : ""}`;
    chip.classList.add(inProgress ? "active" : "done");
  }
  renderStatusLine(generationId);
}

function renderStatusLine(generationId) {
  const p = state.progress.get(generationId);
  const genEl = document.querySelector(`[data-generation-id="${generationId}"]`);
  if (!genEl) return;
  const statusEl = genEl.querySelector(".gen-status");
  if (statusEl) {
    statusEl.textContent = p?.lastStatus ? `“${p.lastStatus.slice(0, 200)}”` : "";
  }
}

// ---------- reference image ----------

async function onUpload(e) {
  const f = e.target.files?.[0];
  if (!f) return;
  try {
    const up = await apiUpload(f);
    state.referenceUpload = up;
    state.referenceImageId = null;
    el.referenceImg.src = up.url;
    el.referencePreview.classList.remove("hidden");
  } catch (err) {
    toast(err.message, true);
  } finally {
    e.target.value = "";
  }
}

function setReferenceFromImage(imageId) {
  state.referenceImageId = imageId;
  state.referenceUpload = null;
  el.referenceImg.src = `/api/images/${imageId}`;
  el.referencePreview.classList.remove("hidden");
}

function clearReference() {
  state.referenceUpload = null;
  state.referenceImageId = null;
  el.referencePreview.classList.add("hidden");
}

// ---------- lightbox ----------

function openLightbox(src) {
  el.lightboxImg.src = src;
  el.lightbox.classList.remove("hidden");
  document.body.classList.add("lightbox-open");
}

function closeLightbox() {
  el.lightbox.classList.add("hidden");
  el.lightboxImg.removeAttribute("src");
  document.body.classList.remove("lightbox-open");
}

// ---------- helpers ----------

function scrollToBottom() {
  requestAnimationFrame(() => {
    el.generations.parentElement.scrollTop = el.generations.parentElement.scrollHeight;
  });
}

function formatTime(ts) {
  const d = new Date(ts);
  return d.toLocaleString();
}

function escapeHtml(s) {
  return String(s).replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c],
  );
}

let toastTimer = 0;
function toast(msg, isError = false) {
  const existing = document.querySelector(".toast");
  if (existing) existing.remove();
  const div = document.createElement("div");
  div.className = `toast${isError ? " error" : ""}`;
  div.textContent = msg;
  document.body.appendChild(div);
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => div.remove(), 3500);
}

// ---------- wire-up ----------

el.referenceImg.addEventListener("click", () => {
  if (el.referenceImg.src) openLightbox(el.referenceImg.src);
});
el.lightbox.addEventListener("click", (e) => {
  if (e.target === el.lightbox) closeLightbox();
});
el.lightboxClose.addEventListener("click", closeLightbox);
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !el.lightbox.classList.contains("hidden")) closeLightbox();
});

el.composeForm.addEventListener("submit", submitGenerate);
el.promptInput.addEventListener("keydown", (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
    e.preventDefault();
    el.composeForm.requestSubmit();
    return;
  }
  handleEmacsKey(e);
});

// textarea で Emacs 風カーソル操作。修飾キーが ctrl のみで、他 (meta/alt/shift) を含まない
// 場合だけ反応する。ブラウザによっては native でも動くが、明示的に実装して環境差を吸収する。
function handleEmacsKey(e) {
  if (!e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
  const ta = e.currentTarget;
  const v = ta.value;
  const s = ta.selectionStart;
  const eSel = ta.selectionEnd;

  const lineStart = (pos) => {
    const i = v.lastIndexOf("\n", pos - 1);
    return i === -1 ? 0 : i + 1;
  };
  const lineEnd = (pos) => {
    const i = v.indexOf("\n", pos);
    return i === -1 ? v.length : i;
  };
  const setCaret = (pos) => {
    ta.selectionStart = ta.selectionEnd = Math.max(0, Math.min(v.length, pos));
  };
  const replaceRange = (from, to, insert = "") => {
    ta.setRangeText(insert, from, to, "end");
    ta.dispatchEvent(new Event("input", { bubbles: true }));
  };

  switch (e.key) {
    case "a":
      e.preventDefault();
      setCaret(lineStart(s));
      return;
    case "e":
      e.preventDefault();
      setCaret(lineEnd(s));
      return;
    case "f":
      e.preventDefault();
      setCaret(s + 1);
      return;
    case "b":
      e.preventDefault();
      setCaret(s - 1);
      return;
    case "n": {
      e.preventDefault();
      const curLineStart = lineStart(s);
      const col = s - curLineStart;
      const curEnd = lineEnd(s);
      if (curEnd >= v.length) { setCaret(v.length); return; }
      const nextStart = curEnd + 1;
      const nextEnd = lineEnd(nextStart);
      setCaret(Math.min(nextStart + col, nextEnd));
      return;
    }
    case "p": {
      e.preventDefault();
      const curLineStart = lineStart(s);
      if (curLineStart === 0) { setCaret(0); return; }
      const col = s - curLineStart;
      const prevEnd = curLineStart - 1;
      const prevStart = lineStart(prevEnd);
      setCaret(Math.min(prevStart + col, prevEnd));
      return;
    }
    case "d":
      e.preventDefault();
      if (s !== eSel) replaceRange(s, eSel);
      else if (s < v.length) replaceRange(s, s + 1);
      return;
    case "h":
      e.preventDefault();
      if (s !== eSel) replaceRange(s, eSel);
      else if (s > 0) replaceRange(s - 1, s);
      return;
    case "k": {
      e.preventDefault();
      const end = lineEnd(s);
      if (s === end && s < v.length) replaceRange(s, s + 1); // 行末なら改行を削除
      else replaceRange(s, end);
      return;
    }
  }
}
el.uploadInput.addEventListener("change", onUpload);
el.clearReference.addEventListener("click", clearReference);
el.archiveBtn.addEventListener("click", archiveActiveThread);
el.deleteBtn.addEventListener("click", deleteActiveThread);
el.newThreadBtn.addEventListener("click", createThread);
el.threadName.addEventListener("click", startThreadRename);
el.threadName.addEventListener("keydown", (e) => {
  if (e.key === "Enter" || e.key === " ") {
    e.preventDefault();
    startThreadRename();
  }
});

await loadThreads();
if (state.threads[0]) selectThread(state.threads[0].id);
