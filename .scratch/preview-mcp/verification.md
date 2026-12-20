# 開発サーバーのプレビュー公開の実装検証

2026-12-20、`feat/preview-mcp`、Mac、sbx v0.57.0、Codex CLI v0.177.4、既存の共通 VM `agent-workspace` を使用した。VM の再作成や共有範囲・ポリシーの変更は行っていない。

## 自動検証

- `npm test` — 30 件成功、失敗 0。実 stdio MCP クライアント、ポート再利用・複数公開、入力検証、部分失敗、終了・ネットワーク変更・外部停止との競合を含む。
- `npm run typecheck` — 成功。
- `npm run lint` — 成功。
- `git diff --check` — 成功。
- Unix ドメインソケットを作るテストは Codex のホストコマンド用サンドボックス内では `EPERM` になるため、承認されたホスト実行で検証した。

## 共通 VM の実機検証

### 事前公開なしの run

`./sandbox.sh run` で Codex を起動し、既存の `workspace/cra-browser-probe` で `BROWSER=none HOST=0.0.0.0 PORT=5173 npm start`、ポート 5174 の簡易 HTTP サーバーを実行した。Codex が `publish_preview` を呼び出し、次の URL を返した。

| VM ポート | Mac 側 URL | Mac からの HTTP 結果 |
| --- | --- | --- |
| 5173 | `http://127.0.0.1:49154/` | 200（React HTML と JS bundle 参照） |
| 5173（再要求） | 同一 URL | 同じ公開設定 |
| 5174 | `http://127.0.0.1:49155/` | 200 |

Codex の `/exit` 後、起動コマンドは終了コード 0。MCP 取り外しと登録削除、VM 停止を確認し、両 URL は接続不能となった。

### 最終版での resume と外部停止

レビューの修正後に `./sandbox.sh resume --port 3000` で上記の会話を再開した。VM 内に React dev server（5173）と簡易 HTTP サーバー（3000）を起動し、Codex から `publish_preview` を呼び出した。

| VM ポート | Mac 側 URL | Mac からの HTTP 結果 |
| --- | --- | --- |
| 3000（事前公開の再利用） | `http://127.0.0.1:3000/` | 200 |
| 5173（新規・再要求） | `http://127.0.0.1:49156/` | 200、`/static/js/bundle.js` も 200 |

別ターミナルから `./sandbox.sh stop` を実行した。起動元はエージェントの SIGTERM により終了コード 1（外部停止時の想定動作）。後始末は完了し、`./sandbox.sh status` は `State: stopped`、`MCP mode: static`、`MCP servers: none`、`Ports: none published`、`Sessions: 0`。固定・動的 URL は両方とも接続不能（curl 終了コード 7、HTTP 000）だった。

## レビューと未確認事項

別レビューで指摘された外部停止との競合と公開中の監視停止について、非同期 sbx コマンド、AbortSignal、15 秒タイムアウト、公開と外部停止のロック、ブリッジの終了待ちを実装した。追加した回帰テストでは修正前に失敗し、修正後に成功した。

実機では Mac の HTTP クライアントで HTML と JavaScript の取得を検証した。Mac の GUI ブラウザによる目視確認、物理ネットワーク切替および管理プロセスの強制 SIGKILL 後の復旧は未確認。ネットワーク変更時の停止・解除は CLI fixture で検証した。

## リファクタリング後の検証

ホスト専用ソケットの通信を Node.js 標準 HTTP に変更し、ポート公開前の識別子照合と終了処理を整理した。`npm test`（30 件成功）、`npm run typecheck`、`npm run lint`、`git diff --check` を再実行した。実機の共通 VM を使用した確認は上記のリファクタリング前の結果。

## 直接 HTTP MCP 方式の検証

[方式の再評価](architecture-research.md)に基づき、管理プロセス内で Streamable HTTP MCP サーバーを起動する構成に変更した。MCP 登録・読み込み・取り外し・削除を非同期化し、セッション専用のヘッダー、Host/Origin、VM 識別子を検証する。登録失敗時にはエラー中のセッション認証値をマスクする。

### 自動検証

- `npm test` — 全32件成功。実 HTTP MCP クライアント、接続認証・Host/Origin・VM 識別子の拒否、同時公開、閉鎖時待機、登録時のツール発見、登録失敗時の認証値マスク、登録中のネットワーク変更、停止と公開の競合を含む。
- `npm run typecheck`、`npm run lint`、`git diff --check` — 成功。

HTTP MCP 登録の非同期化に必要な変更として、ネットワーク監視から登録処理に中断を伝える。遅延する登録中にネットワークが変わる回帰テストでは、中断処理を外すと約9.7秒かかって失敗し、適用後は約2秒で登録・ポート・VMの後始末まで成功した。

### 実機

sbx v0.57.0、既存の共通 VM と同じ固定 Codex Kit を使用した使い捨て VM で検証した。管理対象の VM 名だけを検証名に変更した管理コードの一時コピーで、実際の `PreviewPorts`、`openPreviewSession`、`withPreviewLock` と sbx コマンドを使用した。VM 内の HTTP サーバーを起動し、Codex と同じ sbx MCP gateway に initialize、tools/list、tools/call を送った。

| VM ポート | MCP `publish_preview` の URL | 結果 |
| --- | --- | --- |
| 18765 | `http://127.0.0.1:49157/` | Mac から HTTP 200、本文 `direct-preview-e2e` |
| 18765（再要求） | `http://127.0.0.1:49157/` | 同じ URL を再利用 |
| 18766 | `http://127.0.0.1:49158/` | 別のポートを割り当て |
| 50530（事前公開） | `http://127.0.0.1:50530/` | 固定公開を再利用 |

MCP の受付停止・登録解除、ポート公開の解除、VM 停止後に `state: stopped`、`mcp_servers: []`、公開ポート `[]`、Mac から元の URL に接続できないことを確認した。検証 VM と関連リソースを削除した。

既存の共通 VM を用いた対話型 `run` / `resume` の実機再確認と、HTTP 方式での物理ネットワーク変更・外部停止との競合の実機検証は未実施。`run` / `resume` と競合時の処理は CLI fixture の自動テストで確認済み。
