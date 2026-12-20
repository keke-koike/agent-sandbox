# エージェント隔離環境

Apple Silicon Mac 上で Docker Sandboxes (`sbx`) を使い、許可プロジェクトごとの専用プロファイルで Codex CLI を動かす。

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

準備・起動・通信再検証では `proxy.sandbox` が `direct`、`secret.allowPlaintextHTTP` が `none` であることを確認する。SSH agent 転送が無効と明示されておらず固定ソケットが設定されている場合や、OpenAI 以外の共通認証情報がある場合は、設定を見直す。

OAuth の値は sbx のホスト側ストアで管理する。

## プロジェクトを準備する

```sh
./sandbox.sh prepare /path/to/project
```

既存のプロジェクトの場所を指定できる。例示パスを実際のパスに置き換える。リポジトリ内に独立した作業用プロジェクトを置く場合は `projects/` の直下に置く。専用プロファイルの登録は `.profiles/` に保存する。

準備では共有範囲を検査し、許可プロジェクトの実パスから専用プロファイルを特定する。新規作成時は開発ツールを VM 内に配置し、既存の場合は登録情報と現在の構成を照合する。準備が完了すると VM は停止状態になる。

## 起動・再開と管理

```sh
./sandbox.sh run /path/to/project --port 3000
./sandbox.sh resume /path/to/project --port 3000
./sandbox.sh status /path/to/project
./sandbox.sh stop /path/to/project
```

`run` と `resume` は専用プロファイルの準備も行い、起動前に OAuth、追加認証情報、既存のポート公開設定を確認する。`run` は新しい Codex 会話を開始し、`resume` は保存済みの会話を選ぶ。

`--port` はプレビューが必要な場合に指定する。複数ポートは繰り返し指定できる。公開先は Mac の `127.0.0.1` に限定される。セッション終了や中断時には作成したポート公開を解除し、VM を停止する。

`status` と `stop` は起動中のセッションに対して別のターミナルから実行できる。外部から停止した場合、起動元のセッションコマンドは非ゼロで終了することがある。

起動中にホストの接続ネットワークが変わるとセッションを停止する。再開前に以下のコマンドで使い捨て VM による通信検証を実施し、拒否ルールを追加する。以前の拒否ルールは保持する。

```sh
./sandbox.sh refresh-network /path/to/project
```

キャッシュの削除は npm と pip を対象とする。専用プロファイルのリセットでは sandbox と登録情報を削除し、許可プロジェクトのファイルを保持する。リセットには明示的な `--yes` が必要。

```sh
./sandbox.sh cache-clear /path/to/project
./sandbox.sh reset /path/to/project --yes
```

## 開発ツール

公式 Codex kit に Node.js・npm・TypeScript・Python・Git を用意する。ツールの追加と版の指定は [install_dev_tools.sh](scripts/install_dev_tools.sh)、kit の指定は [profile.ts](scripts/profile.ts) を参照する。プロジェクトが指定する版や lockfile を優先する。

## 検証

```sh
npm test
npm run typecheck
npm run lint
```

コードの整形は `npm run format` で実行する。

2026-12-19 に sbx v0.57.0 で全8管理操作、共有範囲・通信隔離、Codex の起動と会話再開、localhost プレビューを実機検証した。詳細な検証記録は Git 履歴の `54fc3d1:.scratch/sbx-agent-sandbox/verification.md` を参照できる。

## 認証付き Git

ホストで利用できる GitHub の SSH 認証を利用して、専用プロファイルに登録したリポジトリへ push できる。Mac 側で `--git` を指定すると、既存の `origin` の push URL（HTTPS または SSH）から接続先を登録する。以後の起動では保存済みの接続先を使用する。

```sh
./sandbox.sh prepare /path/to/project --git
./sandbox.sh run /path/to/project
```

VM 内ではコミット後、現在のブランチを `sandbox-git push` で送信する。未作成のブランチの作成と fast-forward 更新に対応し、強制更新・削除・タグ操作は受け付けない。worktree 内でも同じコマンドを使える。GitHub 側で設定したブランチ保護が適用される。ホストの SSH 鍵や SSH agent ソケットは VM に共有しない。Git bundle の上限は 64 MiB。認証付き clone/fetch はこの代行役の対象外。

登録を解除するには `./sandbox.sh prepare /path/to/project --no-git` を実行する。接続先を変更する場合は解除後に `origin` を設定し直して再登録する。設計は [ADR 0005](docs/adr/0005-host-git-delegation.md) を参照する。

## 残る検証と制約

- OAuth の長期運用・更新。
- 別の物理 LAN 機器を使った対照検証、ネットワーク切り替え中の状態遷移、強制終了後の回復。
- ディスク上限 30 GiB は目標値。sbx v0.57.0 のローカル sandbox では容量上限を指定できない。

## 設計資料

- [用語集](GLOSSARY.md)
- [設計判断（ADR）](docs/adr/)
