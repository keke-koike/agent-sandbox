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
