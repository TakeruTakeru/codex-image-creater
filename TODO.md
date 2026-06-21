# TODO / 改善候補

優先度順。impact / effort はざっくり感覚値。

## 最優先 (体感が一番変わる)

- [ ] **並列 codex 生成** _(大効果 / 中工数)_
  - 現状は 1 turn で 4 枚を逐次生成 (~90-120s)。CLAUDE.md にも known limitation として記載
  - 4 本の codex thread を並列に走らせて各々 1 枚ずつ出させると 25-30s に短縮
  - 同じ priorContext + useCaseDirective を渡せば一貫性は保てる
  - 該当: `src/codex/client.ts:runImageGenerationTurn`, `src/services/generator.ts:runGeneration`

- [ ] **ネガティブプロンプト** _(大効果 / 低工数)_
  - compose 欄に「除外したいもの」を追加。useCaseDirective に "Do not include: ..." として注入
  - アプリアイコンに文字が混入、人物の指が崩れる、等が一発で抑えられる
  - 該当: `public/index.html` (form 追加), `src/codex/prompts.ts:formatUseCaseDirective`

- [ ] **失敗タイルだけ再生成** _(中効果 / 中工数)_
  - 現状は 4 枚中 1 枚 failed でも 4 枚やり直し
  - 「変えてはダメな 3 枚」を codex に見せて 1 枚だけ追加生成する API + UI
  - 該当: `src/services/generator.ts` (新 endpoint), `public/app.js` (タイル毎の retry ボタン)

## 質の改善

- [ ] **プロンプト拡張ボタン** _(中効果 / 低工数)_
  - 短い日本語 → 詳細な英語プロンプトに codex で拡張。`runTitleTurn` と同じパターン
  - compose の隣に「✨ 詳細化」ボタン
  - 該当: `src/codex/client.ts` (新 method), `src/codex/prompts.ts` (PROMPT_EXPAND_INSTRUCTIONS), `public/app.js`

- [ ] **後段アップスケーラ** _(大効果 / 中工数)_
  - gpt-image-1 の解像度上限が 1536×1024。アイコンや印刷で頭打ち
  - sharp の Lanczos で 2× / 4× の "downloadable" 版を別エンドポイントで提供 (元の PNG は触らない)
  - 重い処理は Real-ESRGAN を子プロセスで呼ぶ案もあり
  - 該当: `src/routes/images.ts`, `src/services/storage.ts`

- [ ] **per-variant の編集 / 再生成** _(大効果 / 中工数)_
  - codex が返す revisedPrompt 4 件を `variants_json` で既に保存している
  - ユーザーに 4 つの "変奏 prompt" を見せ、編集して再生成可能に
  - 「これで次へ」より粒度の細かいリファイン
  - 該当: `public/app.js` (variant 編集 UI), `src/routes/generations.ts` (variant 単体再生成)

## 体験の改善

- [ ] **ライブラリ / お気に入り / 横断検索** _(大効果 / 中工数)_
  - 現状はスレッドに閉じた閲覧のみ
  - `favorites` テーブルを追加、画像に星マーク
  - サイドバー 2 タブ目に「全画像」ビュー、プロンプト本文での検索
  - 該当: `src/db.ts` (新テーブル), `src/routes/images.ts`, `public/index.html`, `public/app.js`

- [ ] **partial image preview** _(中効果 / 低工数)_
  - codex が partial_images notification を吐くようになったら拾うだけ
  - 25s 待つ間に下絵が見える → 体感速度が劇的に変わる
  - 該当: `src/codex/client.ts:handleNotification` (新 item type), `public/app.js` (タイル更新)

- [ ] **参照画像 2 枚 (style + subject)** _(中効果 / 中工数)_
  - 「この被写体をこのスタイルで」を分離指定
  - codex `image_gen` は localImage 複数 OK
  - directive に「image 1 = subject、image 2 = style」と書く
  - 該当: `src/services/generator.ts` (referenceImageSource 拡張), `src/codex/client.ts`, `public/app.js`

- [ ] **ブランドキット / カスタムユースケース** _(中効果 / 中工数)_
  - USE_CASES を固定 4 個ではなくユーザーが追加可能に
  - 例: 「自分の IP の挿絵スタイル」「社内ブランドカラー」
  - 新テーブル `user_use_cases` (id, label, aspect, quality, promptPrefix)
  - 該当: `src/db.ts`, `src/codex/prompts.ts:getUseCase`, `public/app.js`

## 運用 / 保守

- [ ] **コスト・利用量の可視化** _(中効果 / 低工数)_
  - 画像数 × quality でざっくり試算をスレッドヘッダーや empty-state に表示
  - 該当: `public/app.js`, `src/routes/threads.ts` (利用量集計エンドポイント)

- [ ] **削除スレッドの画像 cleanup** _(低効果 / 低工数)_
  - archived スレッドの `data/images/<threadId>/` が残る
  - 起動時 or バッチ job で掃除
  - 該当: `src/db.ts` (起動時), `src/services/storage.ts`

- [ ] **priorContext の token 制御** _(低効果 / 低工数)_
  - 直近 8 turn 固定。長スレッドで膨らむのでサマリ化も検討
  - 該当: `src/services/generator.ts:buildPriorContext`

- [ ] **エクスポート (zip 一括 DL)** _(低効果 / 低工数)_
  - スレッド単位で画像をまとめてダウンロード
  - 該当: `src/routes/threads.ts` (新 endpoint, archiver で zip)

## アイデアメモ (未整理)

- 画像のシード / メタを表示して再現性を担保 (codex が seed を返すか要確認)
- A/B 並べ比較モード (2 つ選んでサイドバイサイド)
- 「2 枚をブレンド」機能 (両方を ref として渡し、特徴を混ぜる)
- mobile UX (現状 loopback only、iPhone から見てもまともに動くか未検証)
- キーボードショートカット (タイル選択、↑↓ で履歴、enter で次へ)
- アンドゥ (選択した親画像を遡って戻る)
- onboarding (初回起動時に「アイコン用ならこの chip」のツアー)
- 進捗の ETA 表示 (過去の生成時間中央値から推定)
