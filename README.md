# エージェント隔離環境

Apple Silicon Mac 上で Docker Sandboxes (`sbx`) を使用する。`sbxenv.yaml` に定義された共通 VM `agent-workspace` で Codex を動かし、`workspace/` のプロジェクトを Mac と VM の両方から編集する。

## 初期設定

[Docker Sandboxes CLI](https://docs.docker.com/sandboxes-cli/) をインストールする。検証済みのバージョンは v0.57.0。ホストで次を実行する。

```sh
sbx login
sbx secret set openai --oauth
```

最初に [ローカル通信ポリシー](https://docs.docker.com/ai-governance/local/) を確認する。

```sh
sbx policy ls --type network
```

新規設定には Docker が推奨する `balanced` が適している。既存の設定が未初期化の場合に `sbx policy init balanced` で初期化できる。ポリシーは同じホスト上の他の sandbox にも適用されるため、既存の設定を変更する場合は影響を確認する。

GitHub の HTTPS 認証を使用する場合は、ホストの SSH agent 転送を無効にする設定も利用できる。

```sh
sbx settings get ssh.agentForwardingEnabled
sbx settings set ssh.agentForwardingEnabled false
```

この設定もホスト全体に適用される。sbx のグローバル認証情報と MCP 登録には意図したものだけを登録する。

## 起動

リポジトリ直下で `./start.sh` を実行する。

```text
1) Codex
2) Paseo on Codex
>
```

`1` はターミナルで Codex を起動する。どちらの選択肢でも、エージェントの起動前に開発プレビュー用のポートを公開し、共通 VM 内に開発プレビュー用スキルを準備する。Matt Pocock スキルの導入と、`.env` に設定された Google Sheets MCP の接続は、VM の初回作成時に `postCreate` で実行する。環境ファイルのプランは次のコマンドで確認できる。

```sh
sbx env plan ./sbxenv.yaml
```

初回は共通 VM と公式 Codex kit が用意され、Codex が起動する。次回以降は同じ VM を再利用する。`./start.sh` は `sbx env run --force` を使い、`postCreate` を含む環境プランを承認プロンプトなしで適用する。適用内容を事前に確認する場合は、上の `sbx env plan` を実行する。

```text
agent-sandbox/
├── sbxenv.yaml
└── workspace/
    ├── project-a/
    └── project-b/
```

workspace 内の全プロジェクトをエージェントが編集できる。環境ファイルは共有範囲の外側に置く。ホストで workspace 内のコードや Git hooks を実行する際には、通常のホスト権限が適用される。

### Paseo on Codex

`2` を選ぶと、同じ `agent-workspace` VM 内に Paseo CLI をインストールしてデーモンを起動する。インストールにはゲスト内の Node.js 22.16 以上と npm が必要。

起動時に VM 内の Paseo のプラグイン機能を有効にし、Generative UI（`anh-chu/genui`）と Better Paseo（`roundreddot/better-paseo`）を未導入の場合はインストールする。個別に無効化したプラグインは、次回起動時も無効のままになる。Web UI ではサイドバーの **Gen-UI Gallery** でサンプルを確認でき、**Settings → Plugins → Better Paseo** で Better Paseo を設定できる。 [Generative UI](https://paseo.sh/plugins/anh-chu/genui) [Better Paseo](https://paseo.sh/plugins/roundreddot/better-paseo)

Mac のブラウザで [Paseo Web UI](http://127.0.0.1:6767/) を開き、`workspace/` のプロジェクトを選んで Codex エージェントを作成する。VM 内でもプロジェクトの絶対パスは Mac 上と同じ。Paseo で起動する Codex には `approval_policy: never` と `sandbox_mode: danger-full-access` が適用され、操作ごとの承認なしで VM 内を操作できる。接続先は Mac のループバックに限定し、Paseo のリレーは無効にしている。 [Paseo の Codex 設定](https://paseo.sh/docs/reference/sdk#codex)

Paseo だけを停止する場合は次を実行する。再開は `./start.sh` の `2` を選ぶ。

```sh
sbx env exec ./sbxenv.yaml -- bash -c '"$HOME/.local/bin/paseo" daemon stop'
```

## 再開と管理

```sh
sbx env run ./sbxenv.yaml -- resume
sbx env create ./sbxenv.yaml
sbx inspect agent-workspace
sbx stop agent-workspace
```

`create` は Codex を起動せずに環境を用意する。承認なしで作成する場合は `sbx env create --force ./sbxenv.yaml` を実行する。会話と開発データは共通 VM の中に保存される。`sbx env exec ./sbxenv.yaml -- <command>` でゲスト内コマンドも実行できる。

`./start.sh` は開発プレビューに使う VM のポート 3000 を Mac の `127.0.0.1:3000` に公開する。現在の公開設定を確認するには次を実行する。

```sh
sbx port ls agent-workspace
```

VM を削除するときは対象と削除プランを確認する。`workspace/` のホスト上のファイルは保持されるが、VM 内の会話、キャッシュ、VM 専用の認証情報は削除対象となる。

```sh
sbx stop agent-workspace
sbx env rm ./sbxenv.yaml
```

## 開発ツール

[環境ファイル](https://docs.docker.com/sandboxes-cli/configuration/environment-files/) は固定した公式 Codex kit と CPU・メモリを宣言する。標準の Python、Git、GitHub CLI、Docker をそのまま使用する。Node.js、npm、TypeScript などは、必要なプロジェクトで指定された版を用意する。追加のサービスが必要であれば標準の `sbx policy allow network --sandbox agent-workspace <destination>` で許可する。

### ホスト側の TypeScript

Mac 側で `mcp-tools/` の型チェックを行うときは、ルートの `.node-version` に記載された Node.js と `package.json` の `packageManager` に記載された pnpm を用意し、次を実行する。

```sh
pnpm install --frozen-lockfile
pnpm typecheck
```

Google Sheets の認証ツールは Mac 側の Node.js で直接動く。pnpm で導入する依存関係は開発時の検証に使う。

### Matt Pocock のスキル

`sbx env create` または `sbx env run` で初めて VM を作成すると、共通 VM から上流の `main` を取得する。スキルはゲストの `~/.agents/skills/matt-pocock` に入り、Codex と Paseo の新しいセッションで利用できる。 [インストーラー](scripts/install-matt-pocock-skills.sh) · [Matt Pocock Skills](https://github.com/mattpocock/skills)

既存 VM で未導入の場合は、Mac 側のリポジトリ直下から一度実行する。

```sh
sbx exec -i agent-workspace bash -s < scripts/install-matt-pocock-skills.sh
```

`$tdd` や `$code-review` で呼び出せる。利用先のプロジェクトで課題管理やドメイン文書の設定が必要なら、`$setup-matt-pocock-skills` を実行する。

### Mac のブラウザで開発プレビュー

`./start.sh` で起動した共通 VM の Codex または Paseo で対象プロジェクトを開き、「Mac のブラウザで確認できるように開発サーバーを起動して」と依頼する。スキル名で指定する場合は `$sandbox-dev-preview` を使う。

開発サーバーが VM 内の `0.0.0.0:3000` で起動したら、Mac のブラウザで [http://127.0.0.1:3000/](http://127.0.0.1:3000/) を開く。このポートは共通 VM 内で共有する。別のプロジェクトに切り替えるときは、先に使用中の開発サーバーを停止する。Mac 側でもポート 3000 が空いている必要がある。

手動で起動する場合、`dev` スクリプトが Vite を直接起動するプロジェクトでは、VM 内で次を実行する。

```sh
pnpm run dev --host 0.0.0.0 --port 3000 --strictPort
```

### Playwright ブラウザ検証

スキルが導入済みの共通 VM では、新しい Codex または Paseo のセッションで「この URL を開いてボタンを押し、ポップアップが出るか確認して」のように依頼する。スキル名を指定する場合は `$sandbox-playwright` を使う。

スキルのソースは [skills/sandbox-playwright/](skills/sandbox-playwright/) で管理し、共通 VM の `~/.agents/skills/sandbox-playwright/` に配置する。

## Google Sheets MCP

自分の Google アカウントで使う場合は、Google Cloud の Personal mode で **Desktop app** の OAuth クライアントを作成し、**Use this client for an AI-powered agent** を有効にする。`sbx mcp auth` は認証時に空いているローカルポートを選ぶため、以前の Web application 用に登録した固定リダイレクト URI を使う場合は Desktop app 用のクライアントを作り直す。 [Google の設定ガイド](https://developers.google.com/workspace/sheets/api/guides/configure-mcp-server#quick_setup_for_personal_use)

Mac 側でリポジトリ直下の `.env` にクライアント情報を引用符なしで記入する。このファイルは Git の除外対象で、VM との共有範囲の外にある。

```dotenv
GOOGLE_SHEETS_CLIENT_ID=xxx.apps.googleusercontent.com
GOOGLE_SHEETS_CLIENT_SECRET=xxx
```

VM の初回作成時に `postCreate` が MCP を登録・接続する。`.env` に両方の値があればセットアップし、Google の OAuth 同意は初めて Sheets を使うときに行う。稼働中の `agent-workspace` に追加する場合は、Mac 側で実行する。

```sh
bash scripts/setup-google-sheets-mcp.sh
```

初回の Sheets 操作を依頼すると、Codex が認証用 MCP ツールを呼び、Mac のブラウザで Google の同意画面を開く。読み書き権限を承認すると、Codex が元の操作を続ける。既存 VM に追加した場合は、新しい Codex セッションで案内用スキルを使える。

認証用の `mcp-tools/google-sheets-auth.ts` は Mac 側で実行され、Google Sheets に対する `sbx mcp auth` とブラウザ起動を行う。Mac 側ではルートの `.node-version` に記載された Node.js を使う。 [Node.js の TypeScript 対応](https://nodejs.org/api/typescript.html#type-stripping) · [Docker のローカル MCP の設定](https://docs.docker.com/sandboxes-cli/mcp-gateway/#local-stdio-server)

## 認証付き Git

GitHub で対象リポジトリを選択した [Fine-grained PAT](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens) を作成し、必要な Contents と Pull requests 権限を設定する。共通 VM に限定してトークンを対話入力で登録する。

```sh
sbx env create ./sbxenv.yaml
sbx secret set github --sandbox agent-workspace
sbx env exec ./sbxenv.yaml -- gh auth setup-git --hostname github.com
```

認証値は sbx のホスト側ストアで管理する。GitHub の SSH URL を使用するリポジトリでは、必要に応じてゲスト内の Git 設定で HTTPS に変換する。

```sh
sbx env exec ./sbxenv.yaml -- git config --global --replace-all --fixed-value url.https://github.com/.insteadOf git@github.com: git@github.com:
sbx env exec ./sbxenv.yaml -- git config --global --replace-all --fixed-value url.https://github.com/.insteadOf ssh://git@github.com/ ssh://git@github.com/
```

以後は Codex セッションの対象プロジェクトで通常の `git push` や `gh pr create` を使用する。書き込み権限とブランチ保護は GitHub 側で管理する。

## 既存 VM からの移行

従来の `agent-workspace` を保持してそのまま利用できる場合は、環境ファイルのプランで構成が一致することを確認し、対話的に `sbx env run ./sbxenv.yaml` で採用する。採用時は既存のデータ、開発ツール、認証、通信ルールが保持される。

過去の独自構成で追加した外向き通信の全許可ルールが不要になった場合は、`sbx policy ls agent-workspace --type network --wide` で確認し、そのルールだけを標準 CLI から削除できる。

```sh
sbx policy rm network --sandbox agent-workspace --resource '**'
```

採用できない場合は、`--name` で別名を指定して新規作成できる。以後の各 `sbx env` 操作でも同じ名前を指定する。旧 VM は意図したタイミングで管理する。

## 検証

```sh
sbx env plan ./sbxenv.yaml
```

環境ファイルのプランを確認する。実際の作成・再開・停止は、必要に応じて別名と空の workspace を持つ使い捨て環境で確認する。

- [用語集](GLOSSARY.md)
- [環境ファイルへの移行設計](.scratch/environment-files/spec.md)
