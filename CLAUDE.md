# CLAUDE.md

このリポジトリで作業する Claude 向けのオリエンテーション。リポジトリのコードからは読み取れない経緯・前提・ハマりどころを中心に残す。

## このアプリは何か

クリエイター向け画像生成 SPA。1 スレッド内で「テキスト (+ 任意の参照画像) → 4 枚生成 → 1 枚選んで改善プロンプト → 再度 4 枚」をループする。

**設計上の唯一の重要事項**: 画像生成は **codex app-server の内蔵 `image_gen` ツール** で行う。OpenAI Images API は codex が使えない時のフォールバックでしかない。`OPENAI_API_KEY` がなくても動く前提で設計されている (codex は ChatGPT 認証経由)。

## クイックスタート

```bash
# codex CLI が ChatGPT 認証済みなら API キーすら不要
npm install
npm run dev   # tsx watch 付き。実装中はファイル保存で codex も再起動する
npm run start # 本番モード (watch なし)。E2E 試したい時はこっち
npm run typecheck
```

開く: http://127.0.0.1:3000 (ループバック固定)

## アーキテクチャ

```
Browser (vanilla JS, SSE) ──HTTP──▶ Fastify (TS) ──stdio JSON-RPC──▶ codex app-server
                                       │
                                       ├── SQLite (data/app.db)
                                       ├── data/images/ (PNG, codex から copyFile)
                                       └── (フォールバック) OpenAI Images API
```

- **Web スレッド ↔ codex スレッド は 1:1**。`threads.codex_thread_id` に codex の UUID を保持
- **1 ジェネレーション = 1 codex ターン**。事前に 4 つの image 行 (idx 0..3) を `pending` で作成しておき、codex から流れてくる image item を到着順にスロット割当
- **進捗は SSE で push** (`started` / `progress` / `complete` / `error` / `done`)

## codex app-server の非自明な事項 (重要)

ここを読まないとハマる。

### 1. `baseInstructions` を使うな、`developerInstructions` を使え
`thread/start` の `baseInstructions` は codex 標準のシステムプロンプト (ツール案内含む) を **全置換** する。これを使うと `image_gen` ツールの存在がモデルに伝わらず、画像が一切生成されない (turn は完走するが items が空)。`developerInstructions` は追加なので OK。

該当: `src/codex/client.ts` の `startThread()`

### 2. `turn.items` は空で来る
`turn/completed` 通知の `turn.items` 配列は **空** で来ることが多い。プロトコルスキーマには載っているが、実運用では `item/started` / `item/completed` の個別通知でストリームされる。

→ クライアントは `item/completed` を購読して `imageGeneration` 型の item を集める。`turn/completed` を待ってまとめて取り出すなら `itemBuckets` に蓄積する形 (`src/codex/client.ts` の `handleNotification`)。

### 3. codex は 1 ターン内で画像を **逐次** 生成
`image_gen` ツール 4 回呼び出しは並列にならない。1 枚ずつ start → complete → 次。1 枚 ~25 秒、4 枚で ~90-120 秒。UI の進捗表示はここを前提に作ってある (`generating` タイル 1 つ + `pending` 3 つ → 完了したら次へ)。

### 4. codex app-server を再起動すると in-memory スレッドが消える
`tsx watch` がファイル変更で server を restart すると、その子プロセスである codex app-server も殺されて新規 spawn される。DB の `codex_thread_id` は古いまま → 次の `turn/start` で `"thread not found"`。

→ `runImageGenerationTurn` は `isThreadNotFoundError` で検知して自動で `thread/start` し直し、generator 側で DB の `codex_thread_id` を上書きする (自己修復)。E2E テストする時は `npm run start` を使うこと。

### 5. 画像データの受け取り方 (codex 0.141 で変わった)
**現行 (codex 0.141.0〜)**: `imageGeneration` item の `item/completed` 通知は `savedPath` を **返さない**。代わりに `result` フィールドに **base64 PNG (約 1.8MB)** を直接埋め込んでくる。item のキーは `type / id / status / revisedPrompt / result` のみ。我々は `result` を base64 デコードして `data/images/<threadId>/<genId>/<idx>.png` に書き込む (`generator.ts` の `decodeBase64Png` で PNG シグネチャ検証してから書く)。

**旧版 (〜0.13x)**: 画像を `~/.codex/generated_images/<uuid>/ig_*.png` に保存し絶対パスを `savedPath` で返していた。`onImageCompleted` は `savedPath` があればそれを `copyFileSync` する後方互換も残してある。

→ ハマりどころ: `savedPath` 前提のコードのままだと「全画像 failed → completedCount=0 → OpenAI フォールバック → API キー無しで全滅 (`OPENAI_API_KEY not configured`)」という連鎖になる。エラー表示が OpenAI 由来でも **真因は codex パスの取りこぼし** のことが多い。codex のバージョンが上がったら `codex app-server generate-json-schema` で `ItemCompletedNotification` の `imageGeneration` の形を再確認すること。

### 6. Sandbox / Approval は最弱で OK
画像生成はネットワーク I/O のみで FS 書き込みも codex 自身の領域。`sandbox: "read-only"` + `approvalPolicy: "never"` で十分。

### 7. JSON-RPC フレーミングは改行区切り
`codex app-server --listen stdio://` は **1 行 1 JSON** (LF 区切り)。`Content-Length` ヘッダ方式ではない。詳細: `src/codex/client.ts` の `onStdout`。

### 8. プロトコルスキーマの参照方法
`codex app-server generate-json-schema --out /tmp/codex-schema` で JSON Schema を吐ける。`/tmp/codex-schema/v2/` 配下に各メソッドの Params/Response/Notification の定義がある。`ClientRequest.json` がメソッド一覧の discriminator。

`codex features list` で `image_generation` が `stable: true` か確認できる。

## 1 ジェネレーションのデータフロー

```
1. POST /api/threads/:id/generate
2. kickoffGeneration (services/generator.ts)
   - 多重ターンロック (locks.ts)
   - 4 件の images 行を pending で挿入
   - 即 generationId を返却
3. runGeneration (バックグラウンド)
   ├── Path 1: codex
   │   ├── observer 経由で item/started, item/completed を SSE に push
   │   ├── codex item id → slot (idx) を到着順に割当
   │   ├── savedPath を copyFileSync で data/images/ にコピー
   │   └── 失敗時は Path 2 へフォールスルー
   └── Path 2: OpenAI Images API (gpt-image-1)
       ├── 4 並列 Promise.all
       └── images.generate or images.edit (referencePngPath 有無で分岐)
4. SSE done → es.close()
```

## ディレクトリ / 重要ファイル

```
src/
├── server.ts                    Fastify ブート、ループバック制限、SIGINT/SIGTERM で codex も殺す
├── config.ts                    .env パース。bool/int パーサ付き
├── db.ts                        better-sqlite3 ハンドル + マイグレーション (起動時 inline) + crash recovery
├── types.ts                     ImageStatus = pending|generating|complete|failed, SseEvent ユニオン
├── sse.ts                       generationId 単位の event bus。late subscriber に 60s 遅延 replay
├── locks.ts                     thread 単位の in-memory ターンロック (409 用)
├── codex/
│   ├── client.ts                JSON-RPC stdio クライアント。observer パターンで item 通知をストリーム
│   └── prompts.ts               IMAGE_GENERATION_INSTRUCTIONS (4 枚必ず作る指示)
├── services/
│   ├── openaiImages.ts          gpt-image-1 generate/edit + 指数バックオフ。Path 2 専用
│   ├── storage.ts               PNG パス算出、書き込み
│   └── generator.ts             runGeneration の本体。Path 1 (codex) + Path 2 (OpenAI)
└── routes/
    ├── threads.ts               create で codex thread/start を呼ぶ (失敗しても DB は作る)
    ├── generations.ts           POST generate, POST select
    ├── images.ts                PNG inline + download (Content-Disposition: attachment)
    ├── uploads.ts               sharp で 2048px 以下に再エンコード
    └── events.ts                SSE。reply.hijack() を呼ぶこと (後述)

public/
├── index.html                   テンプレに gen-progress (チップ), gen-status (commentary 行)
├── styles.css                   tile.loading は静かな pulse dot、tile.generating は accent 枠 + shimmer
└── app.js                       state.progress Map で生成中ジェネの進捗トラッキング
```

## SSE 周りの嵌りどころ

### Fastify v5 では `reply.hijack()` が必須
SSE ハンドラで `reply.raw` に直接書く場合、Fastify の自動レスポンス処理と競合する。`reply.hijack()` を呼んでおく。さもないと **ヘッダすら飛ばない** (response time = ∞ で固まる)。

該当: `src/routes/events.ts`

### バッファ TTL
生成が一瞬で終わるケース (API キーなしで即 fail など) を SSE 接続が間に合わず取り逃さないように、`done` 後 60 秒はイベントバッファを保持する (`src/sse.ts`)。後発接続には replay してそのまま close。

### ハートビート
15 秒ごとに `: keepalive\n\n` を流す。プロキシのアイドル切断対策。

## UX (どう見えるか)

| 状態 | 見た目 |
|---|---|
| pending | 暗い背景 + 「待機中 N/4」+ 小さなパルス dot |
| generating | accent (オレンジ) 枠 + glow + シマーアニメ + スピナー + 「生成中…」|
| complete | 実画像 + hover で「ダウンロード」「これで次へ」 |
| failed | 赤字でエラー文言 |

ヘッダには:
- `gen-meta`: 作成時刻 + 選択状態
- `gen-progress`: 「2/4 完成」チップ (active 時は accent 枠 + パルス、完了で緑)
- `gen-status`: codex agent のコメンタリ (`progress` イベント)

`state.progress` は generationId → {started, completed, failed, total, lastStatus} の Map。SSE 受信時に即時更新し、フル refresh (refetch) 後も `renderStatusLine` で commentary だけ復元する。

## 避けるべき罠

- ❌ `baseInstructions` を使う → ツール案内が消えて画像が出ない
- ❌ `turn/completed` の `turn.items` だけ見る → 空で来る
- ❌ codex を並列前提で UI を組む → 逐次なので「全部 generating」にはならない
- ❌ `reply.send()` も `reply.hijack()` も呼ばずに SSE を始める → Fastify が固まる
- ❌ codex_thread_id を信用して reload 無しで再利用する → server 再起動で消える、必ず "thread not found" を捕捉
- ❌ markTile みたいに CSS クラスだけ swap して innerHTML を更新しない → ラベルが入らず見た目変わらず
- ❌ OPENAI_API_KEY 必須前提の設計に戻す → メインパスは codex

## 検証コマンド

```bash
# 認証/health
codex doctor

# 機能フラグ確認 (image_generation: stable: true を期待)
codex features list | grep image

# プロトコルスキーマ再取得
codex app-server generate-json-schema --out /tmp/codex-schema

# ローカル SSE デバッグ
curl -N http://127.0.0.1:3000/api/events/<generationId>
```

## 既知の制約 / 未着手

- **codex は逐次生成**。本当に並列化したいなら 4 つの codex thread を並列に走らせる必要がある (未実装)
- **reasoning delta** (`ReasoningTextDeltaNotification`) を UI に出してない。思考時間中はコメンタリのみ
- **partial_images** (途中プレビュー) なし。codex app-server がこれを露出してないため
- **クリーンアップ無し**: アーカイブされたスレッドの PNG は残り続ける
- **シングルユーザー前提**。auth/テナント分離なし。HOST=127.0.0.1 で守ってるだけ
- **コスト上限**: `MAX_IMAGES_PER_THREAD` (デフォルト 200) のみ。日次/月次の枠なし

## このプロジェクトの設計判断ログ

- v0 で OpenAI Images API 直叩きにしていたが、ユーザー指摘で codex app-server の `image_gen` ツールが使えると判明 → メインパスを差し替え。`promptVariants.ts` (variant prompt 生成) は不要になり削除済み
- v0 の SSE は `done` 後即削除していたが、即終了するケースで late subscriber が取り逃すバグがあり 60s 保持に変更
- UI は最初「全タイル loading スピナー」だったが、`generating` が見分けられないとの指摘で `pending`/`generating` のビジュアルを別物に。`markTile` も DOM を実書き換えするよう修正
