# エージェント隔離環境

Apple Silicon Mac 上で Docker Sandboxes (`sbx`) を使い、単一の共通 VM で Codex CLI を動かす。リポジトリ直下の `workspace/` を Mac と VM で共有する。

## 準備

起動・管理にはリポジトリ直下の `sandbox.sh` を使う。検証済みの sbx は v0.57.0。ホストには Node.js 24 以降が必要。リポジトリ直下で依存関係をインストールする。

```sh
npm ci
```

最初に Docker と ChatGPT にログインする。

```sh
sbx login
sbx secret set openai --oauth
```

現在の全体ポリシーを確認する。

```sh
sbx policy ls --type network
```

sbx の全体ポリシーが未初期化の場合だけ、初回に拒否優先で初期化する。このリポジトリは `deny-all` を基準に実機検証している。既存のポリシーがある場合は初期化を省略する。

```sh
sbx policy init deny-all
```

上流プロキシの設定を確認し、`direct` 以外の場合は既存環境への影響を確認して変更する。

```sh
sbx settings get proxy.sandbox
sbx settings set proxy.sandbox direct
```

準備・起動・通信再検証では `proxy.sandbox` が `direct`、`secret.allowPlaintextHTTP` が `none` であることを確認する。SSH agent 転送が無効と明示されておらず固定ソケットが設定されている場合や、OpenAI 以外の共通認証情報がある場合は、設定を見直す。GitHub の認証情報は共通 VM に限定して登録する。

OAuth の値は sbx のホスト側ストアで管理する。

## 作業環境を準備する

```sh
./sandbox.sh prepare
```

固定名 `agent-workspace` の VM を準備する。初回は `workspace/` を作成し、開発ツールを VM 内に配置する。既存 VM の場合は識別子、共有範囲、通信設定を照合する。VM の登録情報は `.profiles/` に保存し、準備完了時は VM を停止する。

扱うプロジェクトは `workspace/` の下に置く。Mac と VM の両方から同じファイルを参照・編集できる。例えば Mac 側で `cd workspace/my-project && lazygit` を実行して差分を確認できる。

```text
agent-sandbox/
├── scripts/
│   ├── sandbox/
│   └── mcp-tools/
├── tests/
├── workspace/
│   ├── project-a/
│   └── project-b/
├── .profiles/
└── sandbox.sh
```

エージェントは workspace 内の全プロジェクトにアクセスできる。プロジェクト間の分離は行わない。共有範囲外のホストファイル、ホスト・LAN への通信、認証情報を保護するための検査は引き継いでいる。Mac 側で共有領域のコードや Git hooks などを実行する場合はホストの権限で実行される。

### 以前の構成からの移行

旧 `projects/` から `workspace/` への移行は完了済み。旧 VM と管理情報、そこに保存された会話やキャッシュは保管している。管理コマンドは共通 VM と `workspace/` だけを対象とする。旧構成の別のプロジェクトを利用する場合は自分で `workspace/` に移動する。

## 起動・再開と管理

```sh
./sandbox.sh run --port 3000
./sandbox.sh resume --port 3000
./sandbox.sh status
./sandbox.sh stop
```

`run` と `resume` は VM の準備も行い、起動前に OAuth、追加認証情報、既存のポート公開設定を確認する。`run` は workspace ルートから新しい Codex 会話を開始し、`resume` は共通 VM に保存された会話を選ぶ。対象のプロジェクトは VM 内で選択する。

### 開発サーバーのプレビュー

ポートを事前指定せずに `./sandbox.sh run` を実行し、VM 内の Codex に「開発サーバーを起動して確認用 URL を出して」と依頼できる。Vite なら `npm run dev -- --host 0.0.0.0 --port 5173` で起動し、Codex が専用 MCP Tool `publish_preview({ port: 5173 })` を呼び出す。提示された `http://127.0.0.1:<ホスト側ポート>/` を Mac のブラウザで開く。ホスト側ポートは自動割り当てされ、同じ VM ポートへの要求は公開済み URL を再利用する。複数の開発サーバーも公開できる。

事前にポートが分かっている場合は `--port` も使用できる。複数ポートは繰り返し指定できる。公開先はいずれも Mac の `127.0.0.1` に限定される。セッション終了や中断時には専用 MCP の取り外し、作成したポート公開の解除と VM の停止を行う。

`status` と `stop` は起動中のセッションに対して別のターミナルから実行できる。外部から停止した場合、起動元のセッションコマンドは非ゼロで終了することがある。

起動中にホストの接続ネットワークが変わるとセッションを停止する。再開前に以下のコマンドで使い捨て VM による通信検証を実施し、拒否ルールを追加する。以前の拒否ルールは保持する。

```sh
./sandbox.sh refresh-network
```

キャッシュの削除は npm と pip を対象とする。リセットでは共通 VM と登録情報を削除し、workspace のファイルを保持する。VM に限定して登録した GitHub 認証は再登録する。リセットには明示的な `--yes` が必要。

```sh
./sandbox.sh cache-clear
./sandbox.sh reset --yes
```

## 開発ツール

公式 Codex kit に Node.js・npm・TypeScript・Python・Git を用意する。ツールの追加と版の指定は [install_dev_tools.sh](scripts/sandbox/install_dev_tools.sh)、kit の指定は [profile.ts](scripts/sandbox/profile.ts) を参照する。プロジェクトが指定する版や lockfile を優先する。

## 検証

```sh
npm test
npm run typecheck
npm run lint
```

コードの整形は `npm run format` で実行する。

2026-12-19 に旧専用プロファイル構成を sbx v0.57.0 で実機検証した。詳細な検証記録は Git 履歴の `54fc3d1:.scratch/sbx-agent-sandbox/verification.md` を参照できる。

2026-12-20 に共通 VM への移行、Codex の起動・会話再開、ホストとのファイル同期、localhost プレビューとその解除、ホスト及び別 VM への通信制限を sbx v0.57.0 で実機検証した。

## 認証付き Git

sbx の GitHub 認証を使う。GitHub で対象リポジトリを選択した [Fine-grained PAT](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens) を作成し、Contents と Pull requests を Read and write に設定する。必要なリポジトリにのみアクセスを許可する。

Mac 側で共通 VM を準備し、発行したトークンを対話入力で登録する。

```sh
./sandbox.sh prepare
sbx secret set github --sandbox agent-workspace
./sandbox.sh run
```

認証情報は sbx がホスト側で保管し、GitHub 向けの HTTPS 通信に付与する。GitHub 認証を登録した VM では起動時に `gh auth setup-git` と SSH URL の HTTPS 変換を VM 内の Git 設定に適用する。共有プロジェクトの `https://github.com/`、`git@github.com:`、`ssh://git@github.com/` 形式の remote はそのまま利用できる。

VM 内の対象プロジェクトでコミット後、通常の Git と GitHub CLI を使用する。

```sh
git push -u origin HEAD
gh pr create --head "$(git branch --show-current)" --base main --fill
```

GitHub 側の認証権限が許可する範囲で、GitHub API の操作も可能になる。強制 push、ブランチ・タグ削除、main ブランチへの直接 push などの制限は GitHub の [Rulesets](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/available-rules-for-rulesets) で管理する。

トークンを登録し直す場合は上記の `sbx secret set` を実行する。利用を終了する場合は以下を実行する。

```sh
sbx secret rm github --sandbox agent-workspace
```

2026-12-20 に使い捨て VM で固定 Codex kit に含まれる `gh`、sbx の GitHub secret、Codex セッションからの Git credential helper のプレースホルダー利用を確認した。共通 VM で実際のトークンを使った GitHub API の認証、HTTPS push、ドラフト PR 作成に成功し、所有外リポジトリへの push の dry-run が拒否されることを確認した。検証用 PR は閉じ、検証用ブランチを削除した。

## 残る検証と制約

- OAuth の長期運用・更新。
- 別の物理 LAN 機器を使った対照検証、ネットワーク切り替え中の状態遷移、強制終了後の回復。
- ディスク上限 30 GiB は目標値。sbx v0.57.0 のローカル sandbox では容量上限を指定できない。

## 設計資料

- [用語集](GLOSSARY.md)
- [共通のエージェント隔離環境の設計](.scratch/shared-workspace/spec.md)
