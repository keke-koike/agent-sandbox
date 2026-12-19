# Docker Sandboxes（sbx）を使ったエージェント隔離環境の計画

Status: ready-for-agent

2026-12-19 に、ユーザーは Docker Sandboxes の standalone CLI (`sbx`) を実行基盤に採用した。権限・認証の判断を確定し、専用プロファイル管理、共有範囲の検査、開発ツールの準備、実機検証を実装した。進捗は [実機検証記録](verification.md) と [利用手順](../../README.md) を参照する。従来の [Colima 案](../colima-agent-sandbox/spec.md) の利用要件は本計画に引き継ぐ。

- [実行基盤を sbx に決定した ADR](../../docs/adr/0003-use-docker-sandboxes.md)
- [Git 代行役の ADR](../../docs/adr/0002-delegate-authenticated-git-operations.md)
- [VM 内権限・認証の ADR](../../docs/adr/0004-sbx-permissions-and-credentials.md)
- [実行基盤比較調査](../colima-agent-sandbox/runtime-research.md)
- [用語集](../../GLOSSARY.md)

## 目的

Codex CLI の YOLO 運用を、許可プロジェクトごとの専用プロファイルで利用できるようにする。ホストの共有範囲外のファイル・設定・認証およびホスト・LAN・他 VM 上のサービスを保護する。

`sbx` が提供するローカル sandbox、名前付き VM、ライフサイクル、共有、ホスト側の通信ポリシーと認証プロキシ、開発用 kit、localhost プレビューを利用する。利用方針を実現する際に残る差分を実証し、必要な設定と手順を整える。独自の管理 CLI などは繰り返しの運用で不足が確認された場合に検討する。

## 引き継ぐ利用要件

| 項目 | 方針 |
| --- | --- |
| 対象 | Apple Silicon Mac のローカル sandbox、初期エージェントは Codex CLI。Docker Desktop やクラウド sandbox を導入する前提を置かない。 |
| 共有範囲 | 明示した1つの許可プロジェクト。ホストのホーム全体、sandbox 設定、ホスト認証、SSH agent、ホスト MCP、共有 skills を公開しない。 |
| 専用プロファイル | 正規化した対象パスに対応する名前付き sandbox。プロジェクトを取り違えず、管理対象の sandbox は同時に1つまでとする。無関係な環境は操作しない。 |
| プロジェクト | 既存の場所と構成を維持できる。リポジトリ直下の独立した `projects/` は Git 管理対象外。symlink、ハードリンク、共有範囲外の Git 管理領域などの共有経路を検査する。 |
| 開発 | Node.js・Python・TypeScript・Git を標準とし、追加ツールは信頼する設定で管理する。編集、依存関係取得、ビルド、テストを利用できる。既存の版指定と lockfile を優先する。 |
| 通信 | 宛先の許可リストを要求せず通常の公開インターネットへ接続でき、ホスト・LAN・他 VM のサービスへの直接接続を拒否する。公開 npm・PyPI が利用できる。 |
| プレビュー | 指定したポートのみ Mac の localhost に公開し、HTTP・WebSocket を確認できる。 |
| 停止と再開 | 作業終了時に対象を停止し、再起動時に新しい会話・過去の会話を選べる。異常終了後も状態確認・停止で復旧できる。 |
| 永続状態 | 会話・パッケージキャッシュを専用プロファイルごとに管理する。ChatGPT 認証は共通のホスト側 OAuth を利用する。明示したキャッシュ削除・状態リセットで対象外の状態やプロジェクトコードを削除しない。 |
| リソース | CPU 2 コア、メモリ 4 GiB、ディスク上限 30 GiB を従来の初期案とし、`sbx` の対応範囲・実際の使用量・空き容量に照らして設定する。 |

## 基盤の機能と検証方針

対象機には `sbx` v0.57.0 が導入済み。まず実プロジェクトや本物の秘密値を必要としない使い捨て環境で、次の既製機能を実証する。

| 既製機能 | 確認すること |
| --- | --- |
| `sbx create`, `sbx run`, `sbx ls`, `sbx inspect`, `sbx stop`, `sbx rm` | 明示したパス・名前・リソースで作成し、停止と再開ができる。対象だけを削除してコードを維持できる。別プロジェクトや既存 sandbox を取り違えない。 |
| 共有オプションと設定 | 共有内は読み書きでき、共有範囲外は読み書きできない。`--skills off`、固定の MCP セットを空にする設定、SSH agent 非転送の実効性を確認する。既存の全体設定には無条件で作用しない。 |
| `sbx policy`、作成時の通信拒否 | 個別 sandbox の包括 allow とホスト・LAN・他 VM 宛先の deny の両立を検証する。名前・直接 IP・IPv6・合成ホスト入口・upstream proxy・ネットワーク変更を確認し、到達できる対照経路を使う。保護条件が成立しなければ通常運用を見送る。 |
| `sbx port publish` / `unpublish` | loopback bind、HTTP・WebSocket、LAN と未指定ポートへの公開拒否、ポート競合への対処を確認する。再開時に保持された mapping と今回の指定を照合する。 |
| Codex kit、追加 kit / template | 標準の開発ツールの版・更新方法・再現性を確認し、不足するツールだけを追加する。公開パッケージ取得・ビルド・テストを実行する。 |
| 専用 sandbox の保存状態 | 停止・再開後に作業状態を維持し、別 sandbox から参照できない。パッケージキャッシュだけの削除、対象 sandbox と保持する追加領域の削除が区別できる。 |

通常の終了と中断で停止し、未検証または保護条件が崩れた状態では Codex の YOLO 運用を開始しない。確認用のファイルとサービスは使い捨てのものを使用する。

## 権限と認証の判断

2026-12-19 に以下の方針をユーザーが承認した。VM 内 sudo と専用 Docker Engine を許容し、ChatGPT 認証はホスト側の共通 OAuth を使用する。Git は認証プロキシとサーバー側の厳密な操作制限を優先し、制限を検証できる対象でのみ登録する。詳細は ADR 0004 に記録した。以下は比較時の検討内容である。

### VM 内の権限

`sbx` の標準エージェントは VM 内で sudo と専用 Docker Engine を利用できる。ホスト Docker から分離されるが、従来の仕様の非 root、権限昇格禁止、Docker 操作経路なしとは差がある。公式の kit/template や設定で制限できる範囲、VM 内管理権限を許容する場合に変わる脅威と影響範囲、Git 認証の境界に及ぶ影響を検証して採用する方針を決める。

### Codex と ChatGPT 認証の分離

`sbx` の標準構成は ChatGPT OAuth をホスト側の秘密領域で管理し、認証値を VM 内へ直接渡さずに通信できる。現行の CLI では OpenAI OAuth は global only と記載されている。共通の ChatGPT アカウント認証を利用しつつ会話と保存状態を分ける案、プロジェクトごとに認証も分ける案を比較する。認証の再利用・更新・削除の影響範囲を確認し、通常の停止・再開で再ログインが必要ない運用を確定する。

### Git の認証と操作範囲

必要なプロジェクトだけで、Git トークンをエージェントに返さずに認証付き取得と指定作業用ブランチへの通常 push を許す。別リポジトリ、別 ref、既定ブランチの直接更新、強制 push、削除は拒否するという従来の要求を引き継ぐ。

`sbx` の認証プロキシを優先して調べる。HTTP method/path/query の制御だけでは Git push 本文の ref と更新条件を識別できないため、Git サーバー側の制限など既存の機能と組み合わせられるか検討する。既定の GitHub トークン注入だけで操作制限が成立したと判断しない。追加の Git 代行役が必要なら、安全な境界と必要最小限の実装を別途決める。検証はテスト用 Git サーバーとダミー認証を使用する。

## 進め方

1. `sbx` の使い捨て環境で共有範囲・専用プロファイル・停止再開を確認する。
2. 個別 sandbox の通信制御と localhost プレビューを確認する。
3. VM 内権限、ChatGPT 認証の分離、Git の認証・操作範囲をそれぞれ検討し、判断を記録する。
4. 判断済みの設定で Codex を起動し、必要な開発ツールと実際の会話・再開・削除・異常時復旧を通し検証する。
5. 再現可能な設定、必要最小限の補助処理および利用手順を整える。

ローカル実行基盤の作成は `sbx` に委ねるため、Colima、Docker CLI/Compose、専用ネットワーク保持コンテナ、独自の VM 管理 CLI の実装工程は従来案から外す。

## 公式資料

- [Docker Sandboxes CLI](https://docs.docker.com/sandboxes-cli/)
- [隔離モデル](https://docs.docker.com/sandboxes/security/)、[既定の権限](https://docs.docker.com/sandboxes/security/defaults/)
- [外向き通信](https://docs.docker.com/sandboxes/network-access/)、[通信拒否](https://docs.docker.com/reference/cli/sbx/policy/deny/network/)
- [ポート公開](https://docs.docker.com/sandboxes-cli/workflows/development/)、[ライフサイクル](https://docs.docker.com/sandboxes/lifecycle/)
- [Codex](https://docs.docker.com/sandboxes-cli/agents/codex/)、[認証の管理](https://docs.docker.com/sandboxes-cli/configuration/credentials/)、[認証情報の注入](https://docs.docker.com/sandboxes/credentials/injection/)

## Comments

- 2026-12-19: 実行基盤は `sbx` に決定。権限・認証分離の扱いは個別に検討し、既存ツールの機能を優先する。
- 2026-12-19: VM 内 sudo・専用 Docker Engine、共通 OAuth、サーバー側 Git 操作制限の3案をユーザーが承認。実装と実機検証を開始した。
- 2026-12-19: 管理コマンド・開発ツール・認証付き Codex の会話と再開、共有・通信隔離、プレビュー、ダミー Git の実機検証が通過。実ホスティングの Git 登録などの残件を検証記録に記載した。
