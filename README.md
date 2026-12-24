# asostagram インサイトダッシュボード

Instagram Graph APIから自動収集したasostagramのインサイトデータを可視化するWebアプリ。

## セットアップ手順

### 1. GitHubリポジトリを作成

1. [GitHub](https://github.com) にログイン
2. 右上の「+」→「New repository」
3. リポジトリ名: `asostagram-dashboard`
4. 「Public」を選択（GitHub Pages無料利用に必要）
5. 「Create repository」をクリック

### 2. コードをアップロード

**方法A: GitHubのWebUIから直接アップロード**

1. 作成したリポジトリページで「uploading an existing file」をクリック
2. このフォルダ内の全ファイル・フォルダをドラッグ＆ドロップ
3. 「Commit changes」をクリック

**方法B: Gitコマンド（PCにGitがインストール済みの場合）**

```bash
cd asostagram-dashboard
git init
git add .
git commit -m "initial commit"
git branch -M main
git remote add origin https://github.com/（あなたのユーザー名）/asostagram-dashboard.git
git push -u origin main
```

### 3. GitHub Pagesを有効化

1. リポジトリの「Settings」→「Pages」
2. 「Source」で **「GitHub Actions」** を選択
3. 保存

### 4. 自動デプロイを確認

1. コードをpushすると `.github/workflows/deploy.yml` が自動実行される
2. 「Actions」タブで進捗を確認
3. 完了後、以下のURLでアクセス可能:

```
https://（あなたのユーザー名）.github.io/asostagram-dashboard/
```

## 運用メモ（GAS側）

GASのコードは `gas/Code.gs`。スプレッドシート「asostagram インサイト」に紐づくApps Scriptで動く。

### アクセストークン

長期ユーザートークン（60日）は再交換しても期限が延びないため、期限のないページトークンで運用する。

1. Metaでユーザートークンを再発行し、設定シートの `ACCESS_TOKEN` に貼る
2. メニュー「📊 asostagram → トークンを無期限化（再発行後に実行）」を実行

日次収集の冒頭でトークンの有効性と期限を点検し、無効・期限間近なら `NOTIFY_EMAIL` にメールが届く。
実際の期限は設定シートの `TOKEN_EXPIRES` / `DATA_ACCESS_EXPIRES` に記録される。

### ハッシュタグ収集

1. 設定シートに `HASHTAGS` 行を追加（`#` なし・カンマ区切り。例: `my_aso,阿蘇`）
2. メニュー「ハッシュタグ投稿を今すぐ取得」で動作確認
3. メニュー「ハッシュタグ収集トリガーを設定」で毎日8時台の自動実行を登録

「ハッシュタグ」シートに保存され、ダッシュボードの「ハッシュタグ」タブで候補・紹介済みの印を付けられる。
画像は失効対策としてDriveに保存する（設定シートに `HASHTAG_SAVE_THUMBNAILS` = `FALSE` で無効化）。
保存先はリール用フォルダと同じ階層の `hashtag_thumbnail` フォルダ（初回に自動作成し、IDを設定シートの `HASHTAG_THUMBNAIL_FOLDER_ID` に記録。別のフォルダを使う場合はこの値を書き換える）。

### 書き込みの保護（編集キー）

設定シートに `WRITE_KEY` 行を追加して合言葉を入れると、タイトル保存などの書き込みに同じ合言葉が必要になる。
ダッシュボードでは初回保存時に入力を求められ、そのブラウザに保存される（右上「🔑 編集キー」で変更）。
`WRITE_KEY` が空欄の間は保護されない。

### コード変更の反映

- 収集処理（トリガーで動く関数）は、エディタに保存した時点で反映される
- ダッシュボード向けAPI（`doGet`）の変更は、「デプロイを管理 → 編集 → 新バージョン」で既存デプロイを更新する（URLは変わらない）

### GASの自動反映（任意）

`.github/workflows/deploy-gas.yml` が、`main` への push 時に `gas/` をApps Scriptへ反映する。初回のみ準備が必要。

1. `npm install -g @google/clasp@2.4.2` と `clasp login` を実行
2. `gas/` で `.clasp.json`（`{"scriptId":"<スクリプトID>","rootDir":"."}`）を作り、`clasp pull` で `appsscript.json` を取得してコミット
   （`clasp push` はプロジェクト全体を `gas/` の内容で置き換える。Apps Script側にしかないファイルがあれば、pullで取り込んでから使う）
3. GitHubのリポジトリシークレットに `CLASPRC_JSON`（`~/.clasprc.json` の中身）と `GAS_SCRIPT_ID` を登録

準備が済むまではワークフローは何もせず終了する。

## ローカルでのAPI差し替え

`.env.local` に `VITE_API_URL=<URL>` を書くと、開発時だけ参照先を差し替えられる（検証用デプロイやモック向け）。

## API URLの変更

GASのWebアプリURLが変わった場合は、`src/App.jsx` の冒頭にある `API_URL` を更新してください。

```javascript
const API_URL = 'https://script.google.com/macros/s/xxxxx/exec'
```

## ローカル開発

```bash
npm install
npm run dev
```

`http://localhost:5173` でプレビューできます。
