# エージェント隔離環境

Apple Silicon Mac 上で Docker Sandboxes（`sbx`）を使い、共通 VM `agent-workspace` で Codex を動かす。作業対象のプロジェクトは、このリポジトリ直下の `workspace/` に置く。Mac と VM で同じ絶対パスからアクセスでき、エージェントは `workspace/` 内の全プロジェクトを編集できる。

[sbxenv.yaml](sbxenv.yaml) は `workspace/` の共有、公式 Codex kit のダイジェスト、2 CPU、メモリ 4 GB、ホストからのスキル共有の無効化を宣言する。`workspace/` は Git の追跡対象外で、環境ファイル、起動スクリプト、`.env` は共有範囲の外にある。Mac 上で workspace 内のコードや Git hooks を実行すると、Mac 側の権限が適用される。

## 初期設定と起動

[Docker Sandboxes CLI](https://docs.docker.com/sandboxes-cli/) をインストールする。このリポジトリでは `sbx` v0.57.0 で環境プランを確認している。Mac のターミナルでログインし、OpenAI の OAuth 認証を設定する。

```sh
sbx login
sbx secret set openai --oauth
```

このリポジトリのルートで、共有ディレクトリを用意して起動する。

```sh
mkdir -p workspace
sbx env plan ./sbxenv.yaml
./start.sh
```

- **1) Codex** はターミナルで Codex を起動する。
- **2) Paseo on Codex** は VM 内で Paseo を起動する。利用条件は [Paseo on Codex](#paseo-on-codex) を参照。

どちらも共通 VM を作成または再利用し、Mac の `127.0.0.1:3000` に開発プレビュー用ポートを公開して、VM に `sandbox-dev-preview` スキルを配置する。`./start.sh` は `sbx env run --force` で環境プランの承認プロンプトを省略する。適用内容は上の `sbx env plan` で確認できる。

VM を初めて作成すると、Mac 上で `postCreate` が実行され、VM に Matt Pocock のスキルを導入する。`.env` を設定済みの場合は、[Google Sheets MCP](#google-sheets-mcp) の登録と接続も行う。既存 VM への導入手順は各機能の節を参照。

### 通信ポリシー

Mac 側で現在の設定を確認する。未初期化のホストでは `sbx policy init balanced` で初期化できる。ポリシー設定は同じ Mac 上の他の sandbox にも影響する。 [Docker のローカル通信ポリシー](https://docs.docker.com/ai-governance/local/)

```sh
sbx policy ls --type network
sbx policy ls agent-workspace --type network --wide
```

共通 VM に通信先を追加する場合は `sbx policy allow network --sandbox agent-workspace <destination>` を使う。

### VM 内の pnpm

`./start.sh` は、どちらのメニューでもルートの `package.json` に指定したバージョンの pnpm を VM の `~/.local/bin/pnpm` に用意する。pnpm 自体の初回導入には npm を使う。起動時に `node` または `npm` が見つからない場合は、公式配布の Node.js 24.13.0（npm 同梱）を VM の `~/.local/share/paseo-node` に導入する。Node.js の配布ファイルは Mac 側で `nodejs.org` から取得してチェックサムを検証し、VM に転送する。pnpm の初回導入には VM から npm レジストリへの接続が必要。セットアップに失敗しても `1` は Codex を起動する。

### Paseo on Codex

`2` を選ぶと、起動スクリプトは必要に応じて pnpm で `@getpaseo/cli@0.22.4` を VM の `~/.local/share/paseo` にインストールし、デーモンを起動する。Mac のブラウザで [Paseo Web UI](http://127.0.0.1:6767/) を開き、`workspace/` 内のプロジェクトを選んで Codex エージェントを作成する。

デーモンのポート 6767 は Mac のループバックに公開する。Paseo のリレーは無効で、Paseo 経由の Codex には `approval_policy: never` と `sandbox_mode: danger-full-access` が適用される。 [Paseo の Codex 設定](https://paseo.sh/docs/reference/sdk#codex)

Generative UI（`anh-chu/genui`）と Better Paseo（`roundreddot/better-paseo`）は、未導入ならインストールする。個別に無効化したプラグインの設定は保持される。 [Generative UI](https://paseo.sh/plugins/anh-chu/genui) · [Better Paseo](https://paseo.sh/plugins/roundreddot/better-paseo)

Paseo デーモンを停止するには次を実行する。再開するには `./start.sh` で `2` を選ぶ。

```sh
sbx env exec ./sbxenv.yaml -- bash -c 'export PATH="$HOME/.local/bin:$HOME/.local/share/paseo-node/bin:$PATH"; "$HOME/.local/share/paseo/node_modules/.bin/paseo" daemon stop'
```

## 開発プレビューとブラウザ検証

### Mac のブラウザでプレビュー

`./start.sh` で起動した Codex または Paseo で対象プロジェクトを開き、「Mac のブラウザで確認できるように開発サーバーを起動して」と依頼する。スキル名で指定する場合は `$sandbox-dev-preview` を使う。

開発サーバーが VM 内の `0.0.0.0:3000` で応答したら、Mac で [http://127.0.0.1:3000/](http://127.0.0.1:3000/) を開く。ポート 3000 は VM 内のプロジェクト間で共有するため、切り替えるときは使用中のサーバーを停止する。Mac 側のポートも空けておく。 [開発プレビュースキルの手順](skills/sandbox-dev-preview/SKILL.md)

### VM 内で Playwright を使う

Playwright スキルを初めて使う場合は、共通 VM を作成した後、Mac のリポジトリルートから VM 内の `~/.agents/skills/` に配置する。作成済みの VM が停止中の場合は `sbx env exec` が起動する。

```sh
tar --no-mac-metadata --no-xattrs -C skills -cf - sandbox-playwright |
  sbx env exec -i ./sbxenv.yaml -- bash -ec 'mkdir -p "$HOME/.agents/skills"; tar -xf - -C "$HOME/.agents/skills"'
```

VM 内に Node.js と npm を用意し、新しい Codex または Paseo のセッションで `$sandbox-playwright` を指定して検証を依頼する。初回は同梱スクリプトで Playwright CLI と Chromium をセットアップする。VM 内のアプリを検証するときは VM 内のループバック URL を指定する。 [Playwright スキルの手順](skills/sandbox-playwright/SKILL.md)

## Matt Pocock のスキル

VM の初回作成時に、インストーラーが上流の `main` を取得し、VM 内の `~/.agents/skills/matt-pocock` に配置する。既存 VM に導入する場合は Mac のリポジトリルートから次を実行する。配置先が存在する場合、インストーラーはそのまま終了する。 [インストーラー](scripts/install-matt-pocock-skills.sh) · [Matt Pocock Skills](https://github.com/mattpocock/skills)

```sh
sbx exec -i agent-workspace bash -s < scripts/install-matt-pocock-skills.sh
```

新しい Codex または Paseo のセッションで、`$tdd` や `$code-review` など、導入したスキルを呼び出せる。

## Google Sheets MCP

Google Cloud の Personal mode で **Desktop app** の OAuth クライアントを作成し、**Use this client for an AI-powered agent** を有効にする。認証時に `sbx mcp auth` が Mac 上の空きポートを使って OAuth のコールバックを受け取る。 [Google の設定ガイド](https://developers.google.com/workspace/sheets/api/guides/configure-mcp-server#quick_setup_for_personal_use)

Mac 側で [.node-version](.node-version) の Node.js を用意し、リポジトリ直下の `.env` にクライアント情報を引用符なしで記入する。`.env` は Git の追跡対象外。

```dotenv
GOOGLE_SHEETS_CLIENT_ID=xxx.apps.googleusercontent.com
GOOGLE_SHEETS_CLIENT_SECRET=xxx
```

両方の値がそろっていれば、VM の初回作成時に `postCreate` が Mac 上で `google-sheets` と `google-sheets-auth` を登録し、対象 VM に接続する。既存 VM に追加する場合は VM を起動した状態で Mac から実行する。

```sh
bash scripts/setup-google-sheets-mcp.sh
```

新しい Codex セッションで `$sandbox-google-sheets` を指定して Sheets の操作を依頼できる。OAuth が必要になると、`google_sheets_sign_in` が Mac のブラウザで同意画面を開く。権限を承認すると、Codex が元の操作を再試行する。認証用 MCP は Mac 側の Node.js で動く。 [案内スキル](skills/sandbox-google-sheets/SKILL.md) · [認証ツール](mcp-tools/google-sheets-auth.ts)

## GitHub の HTTPS 認証

GitHub で対象リポジトリを選択した fine-grained PAT を作成し、用途に応じて Contents と Pull requests の権限を設定する。トークンは `agent-workspace` に限定して対話入力で登録する。 [GitHub の PAT 設定ガイド](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens)

```sh
sbx env create ./sbxenv.yaml
sbx secret set github --sandbox agent-workspace
sbx env exec ./sbxenv.yaml -- gh auth setup-git --hostname github.com
```

トークンは sbx のホスト側ストアで管理される。GitHub の SSH リモートを使うプロジェクトでは、必要に応じて VM の Git 設定で HTTPS に変換する。

```sh
sbx env exec ./sbxenv.yaml -- git config --global --replace-all --fixed-value url.https://github.com/.insteadOf git@github.com: git@github.com:
sbx env exec ./sbxenv.yaml -- git config --global --replace-all --fixed-value url.https://github.com/.insteadOf ssh://git@github.com/ ssh://git@github.com/
```

VM 内の対象プロジェクトから通常どおり `git push` や `gh pr create` を使う。書き込み権限とブランチ保護は GitHub 側で管理する。SSH agent 転送を無効にする場合は Mac で `sbx settings set ssh.agentForwardingEnabled false` を使う。この設定はホスト全体に適用される。

## 共通 VM の管理

Mac のリポジトリルートから実行する。

| 操作 | コマンド |
| --- | --- |
| 環境プランを確認 | `sbx env plan ./sbxenv.yaml` |
| Codex を起動せずに VM を作成 | `sbx env create ./sbxenv.yaml` |
| Codex のセッションを再開 | `sbx env run ./sbxenv.yaml -- resume` |
| VM 内でシェルを開く | `sbx env exec -it ./sbxenv.yaml -- bash` |
| VM の状態を確認 | `sbx inspect agent-workspace` |
| ポートの公開状況を確認 | `sbx port ls agent-workspace` |
| VM を停止 | `sbx stop agent-workspace` |

VM を削除する場合は `sbx env rm ./sbxenv.yaml` で対象と削除プランを確認する。ホストの `workspace/` は保持され、VM 内の会話、キャッシュ、開発ツールなどの状態は失われる。

- [用語集](GLOSSARY.md)
