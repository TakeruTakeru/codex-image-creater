# codex-image-creater

クリエイター向けの画像生成 Web アプリ。1 スレッドで「テキスト (+ 任意の参照画像) → 4 枚生成 → ベスト 1 枚を選ぶ → 改善プロンプトで再度 4 枚生成」をループする。

メインパスは [codex CLI](https://github.com/openai/codex) の app-server を子プロセスで起動し、その内蔵 `image_gen` ツールに 1 ターンで 4 枚を作らせる。**自分の ChatGPT アカウントで codex CLI が認証済みなら、追加の API キーは不要**。

## 前提

- Node.js **20+**
- `codex` CLI が PATH にあり、ChatGPT アカウントで認証済み (`codex doctor` で確認)
- `codex features list | grep image` で `image_generation: stable` であること
- 動作確認: macOS / Linux (Windows は未確認)

OpenAI Images API (`gpt-image-1`) フォールバックだけで使う場合は codex 不要、代わりに `OPENAI_API_KEY` を設定。

## 起動

```bash
git clone https://github.com/TakeruTakeru/codex-image-creater.git
cd codex-image-creater
npm install
npm run dev
# → http://127.0.0.1:3000
```

`.env` は不要 (デフォルトで codex 経由)。挙動を調整したいときだけ `.env.example` を `.env` にコピーして上書き。

## 構成

- バックエンド: TypeScript / Fastify / SQLite (better-sqlite3) / SSE
- 画像生成 (メイン): `codex app-server` の `image_gen` ツール (`~/.codex` 配下の認証情報を使う)
- 画像生成 (フォールバック): OpenAI Images API (`gpt-image-1`) 4 並列。`OPENAI_API_KEY` が設定されているときのみ有効
- スレッド: web スレッド ↔ codex スレッド を 1:1 対応。codex プロセスが再起動して thread が消えた場合は自動で再作成
- フロント: `public/` の vanilla HTML/CSS/JS

```
src/         バックエンド (TypeScript)
public/      フロント (静的)
data/        SQLite と生成画像 (実行時に自動生成、Git 管理外)
scripts/     検証用 PoC (本番未使用)
```

## 環境変数

| 変数 | 既定値 | 意味 |
|---|---|---|
| `HOST` | `127.0.0.1` | バインドホスト。ループバック固定が安全。LAN/外部公開する場合は自己責任で `0.0.0.0` 等に変更 |
| `PORT` | `3000` | HTTP ポート |
| `CODEX_ENABLED` | `true` | codex app-server 連携の有無 |
| `OPENAI_API_KEY` | (未設定) | フォールバック専用。未設定なら codex のみで動く |
| `IMAGE_MODEL` | `gpt-image-1` | フォールバック時の画像モデル |
| `IMAGE_QUALITY` | `medium` | `low` / `medium` / `high` |
| `IMAGE_SIZE` | `1024x1024` | 画像サイズ |
| `MAX_IMAGES_PER_THREAD` | `200` | スレッドあたり生成上限 (コストガード) |
| `MAX_UPLOAD_BYTES` | `4194304` | 参照画像アップロードの最大バイト |

## トラブルシューティング

- **生成が始まらない / 全タイル failed**: 多くの場合 codex 経路の取りこぼし。まず `codex doctor` と `codex features list | grep image` で codex 側を確認。一時的に `CODEX_ENABLED=false` + `OPENAI_API_KEY=...` でフォールバック経路に切り替えると切り分けやすい。
- **`thread not found` がログに出る**: `npm run dev` の watch で再起動した直後に発生する想定内のエラー。自動で codex スレッドが再作成されるので無視して OK。継続的に発生する場合は `npm run start` (watch なし) で試す。
- **画像が 1 枚ずつしか進まない**: codex app-server は 1 ターン内で `image_gen` を **逐次** に呼ぶ仕様。4 枚で 90〜120 秒かかるのは正常。
- **ループバック以外からアクセスしたい**: デフォルトの `HOST=127.0.0.1` は意図的なセキュアデフォルト。LAN 上の別端末からアクセスしたい場合のみ `HOST=0.0.0.0` を設定する (認証は無いのでネットワーク前提を必ず確認)。

## 出先のスマホから使う (任意)

自分専用に「自宅 Mac で常駐 → 外出先のスマホから使う」運用にしたい場合、[Tailscale](https://tailscale.com/) が一番ラク。コードはいじらず、ループバック設定のまま外出先から繋がる。

```bash
# Mac 側
brew install --cask tailscale            # アプリでログイン
tailscale serve --bg --https=443 http://127.0.0.1:3000
caffeinate -i npm run start              # スリープ抑止しつつ起動
```

スマホ側は App Store / Play から Tailscale を入れて同じアカウントでログインし、`tailscale serve status` で表示された `https://<mac-name>.<tailnet>.ts.net` をブラウザで開く。

- 公開 URL は **Tailnet 内からのみ解決可能** (世界からは見えない)
- 認証は Tailscale アカウントが担当 (他人は URL を知っていても弾かれる)
- HTTPS 証明書も自動

注意: Mac がスリープすると当然落ちる。`caffeinate` を使うか、システム設定で自動スリープを無効化する。

## 設計メモ

codex app-server を扱う上でのハマりどころ・設計判断は [`CLAUDE.md`](./CLAUDE.md) に詳しく書いてある。コントリビュート時は一読推奨。

## ライセンス

[MIT](./LICENSE) © TakeruTakeru
