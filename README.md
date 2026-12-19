# エージェント隔離環境

Apple Silicon Mac 上で Docker Sandboxes (`sbx`) を使い、許可プロジェクトごとの専用プロファイルで Codex CLI を動かす。

## 準備

起動・管理にはリポジトリ直下の `sandbox.sh` を使う。内部処理の実行には `sbx` v0.57.0 とホストの Node.js 24 以降が必要。リポジトリ直下で依存関係をインストールする。

```sh
npm ci
```

最初に Docker と ChatGPT にログインする。

```sh
sbx login
sbx secret set openai --oauth
```

未初期化の Docker Sandboxes では全体の通信ポリシーを拒否優先にする。既存の環境がある場合は設定を確認してから変更する。

```sh
sbx policy init deny-all
sbx settings set proxy.sandbox direct
```

許可プロジェクトの作成時に対象限定の公開 TCP 通信を許可し、Mac の直接接続ネットワーク、プライベート CIDR、ホスト用の合成アドレスを拒否する。

OAuth の値は sbx のホスト側ストアで管理する。

## プロジェクトを準備する

```sh
./sandbox.sh prepare /path/to/project
```

既存のプロジェクトの場所を指定できる。例示パスを実際のパスに置き換える。リポジトリ内に独立した作業用プロジェクトを置く場合は `projects/` の直下に置く。専用プロファイルの登録は `.profiles/` に保存する。

準備では共有範囲を検査し、安定した名前の sandbox を作成する。標準 Codex kit と追加の開発ツールを VM 内に配置し、共有範囲、MCP、認証状態、通信設定を照合して停止する。

## 起動・再開と管理

```sh
./sandbox.sh run /path/to/project --port 3000
./sandbox.sh resume /path/to/project --port 3000
./sandbox.sh status /path/to/project
./sandbox.sh stop /path/to/project
```

`--port` は必要な場合に指定する。複数ポートは繰り返し指定できる。公開先は Mac の `127.0.0.1` に限定される。`run` は新しい Codex 会話を開始し、`resume` は保存済みの会話を選ぶ。通常終了と中断時には専用プロファイルを停止する。

ホストの接続ネットワークが変わった場合は再検証してから再開する。以前の拒否ルールは保持する。

```sh
./sandbox.sh refresh-network /path/to/project
```

キャッシュの削除と専用プロファイルの状態削除は別操作として扱う。状態削除には明示的な `--yes` が必要。

```sh
./sandbox.sh cache-clear /path/to/project
./sandbox.sh reset /path/to/project --yes
```

## 開発ツール

- Codex CLI 0.177.4（公式 kit の digest を固定）
- Node.js 24.24.0、npm 11.21.3（公式 Node.js 配布物を SHA-256 で照合）
- TypeScript 5.9.3
- Python 3.13.5、Git 2.47.3（Debian trixie のパッケージ）

プロジェクトが指定する版や lockfile を優先する。追加する標準ツールは `scripts/install_dev_tools.sh` を変更し、使い捨て環境で検証する。CPU 2コア、メモリ4 GiB を指定する。ローカル `sbx create` にディスク容量上限の指定がないため、30 GiB の上限は実装していない。

## 検証

```sh
npm test
npm run typecheck
npm run lint
```

コードの整形は `npm run format` で実行する。

ネットワークの再検証は `./sandbox.sh refresh-network /path/to/project` で実行する。使い捨て sandbox を作成し、ホストへの接続拒否、公開レジストリへの接続、別 VM のサービスへの接続拒否を確認してから通信ポリシーを更新する。過去の実機検証結果と未検証事項は [実機検証記録](.scratch/sbx-agent-sandbox/verification.md) を参照する。

## 認証付き Git

認証が必要なプロジェクトは、固定リポジトリと作業用ブランチのサーバー側制限を確認してから登録する方針。現在は認証付き Git の通常起動を有効化していない。GitHub の場合は対象リポジトリ限定の認証権限と、ブランチ・タグ作成、削除、強制更新、既定ブランチ直接更新などの拒否を組み合わせて検証する。共通の Git トークンを利用する起動経路は拒否する。

ダミーの Git HTTP サーバーで、sbx の認証プロキシによるヘッダー置換、認証値が環境に出ないこと、固定リポジトリの取得、既存の作業用ブランチへの fast-forward 更新、禁止操作の拒否を検証済み。
