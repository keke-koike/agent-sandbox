# 開発サーバーのプレビュー公開 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [x]`) syntax for tracking.

**Goal:** VM 内の Codex が `publish_preview({ port: 5173 })` を呼ぶと Mac から開ける URL が返り、セッション終了時に公開が解除される。

**Architecture:** Mac 上のセッション管理プロセスが sbx のポート公開と後始末を一元管理する。方式の再評価後、同じプロセス内で Streamable HTTP MCP サーバーを動かし、sbx gateway からセッション専用ヘッダーと VM 識別子で認証して直接公開要求を処理する。VM 内には追加の管理権限やホストへの直接通信経路を渡さない。[公開方式の再評価](architecture-research.md)

**Tech Stack:** Node.js 24+, TypeScript (Node の型消去実行), sbx v0.57.0, `@modelcontextprotocol/sdk` 1.32.3, Node.js の `net`・`node:test`。

**Spec:** [spec.md](spec.md)

## Global Constraints

- 固定の共通 VM `agent-workspace` を利用し、VM の再作成や reset を必要としない。
- ホストへの公開は `127.0.0.1` の `tcp4` に限定する。VM やホスト IP、ホストポート、任意コマンドは MCP の入力としない。
- 既存の `--port`、OAuth、GitHub 認証、共有範囲、通信制限、ネットワーク変更時の停止を維持する。
- 通常終了後の設定は `mcp_mode: static`、`mcp_servers: []`、公開ポートなし。管理外のポートや MCP が存在する場合の既存の起動拒否を維持する。
- ブラウザは人間が開く。画面操作・ブラウザ自動起動はこの機能に含めない。
- SDK をホストの管理リポジトリに導入する。`package-lock.json` と `pnpm-lock.yaml` を同期する。

## Review Focus

- 同じ VM ポートへの要求が重なる場合は URL を再利用し、`--port` での事前公開とも重複させない（Task 1, 2）。
- `sbx port publish` が成功した後に出力解析や接続が失敗しても、公開解除の対象を失わない（Task 1）。
- セッション終了処理とツール呼び出しが競合しても、閉鎖後の公開要求が実行されない（Task 2, 3）。
- VM が停止・差し替えられた場合、動的公開による再起動や別 VM への操作を避ける（Task 1, 3）。
- 一部の公開解除、MCP の登録・取り外しに失敗した場合もその他の後始末を試み、VM を停止し、エラーを報告する（Task 3）。

## ファイル構成

| ファイル | 責務 |
| --- | --- |
| `scripts/mcp-tools/preview-ports.ts` | 固定・動的ポート公開、sbx JSON の検証、所有する公開の解除 |
| `scripts/mcp-tools/preview-mcp.ts` | SDK を使った認証付き HTTP MCP Tool、公開要求の受付・終了 |
| `scripts/mcp-tools/preview-session.ts` | ホスト上のセッション専用 MCP 登録・読み込み・取り外し・登録削除 |
| `scripts/sandbox/session.ts` | 既存の run/resume のライフサイクルに上記を組み込む |
| `scripts/sandbox/sbx.ts` | 既存の識別子照合・コマンド呼び出しと中断可能な非同期読み取り |
| `scripts/sandbox/preview-lock.ts` | 動的公開と外部停止を直列化 |
| `tests/preview-ports.test.ts` | sbx の呼び出し規約とエラー・再利用の検証 |
| `tests/preview-mcp.test.ts` | 実 HTTP MCP Client → 認証・公開処理・受付終了の検証 |
| `tests/session.test.ts`、`tests/fixtures/sbx.cjs` | 実 CLI の起動・終了順序と既存の回帰検証 |
| `package.json`、両 lockfile、`README.md` | 依存関係と利用方法 |

---

### Task 1: 固定・動的ポート公開の統合

**Files:** Create `scripts/mcp-tools/preview-ports.ts`, `tests/preview-ports.test.ts`; Modify `scripts/sandbox/sbx.ts` if needed for reader injection.

**Interfaces:** `PreviewPorts(expectedId: string, read = readSbxAsync)` は `publishFixed(port: number, signal?: AbortSignal): Promise<string>`、`publishDynamic(port: number, signal?: AbortSignal): Promise<string>`、`releaseAll(): Promise<void>` を提供する。`parsePreviewPort(input: unknown): number` は `{port: integer}` のみを受理する。後続タスクはこの一つのインスタンスをセッションで共有する。

- [x] **失敗するテストを追加。** `parsePreviewPort` で `1`、`65535` を受理し、`0`、`65536`、`2.5`、`"5173"`、`null`、欠落、余分な `host`・`sandbox`・`command` を拒否する。無効な入力では sbx を呼び出さない。
- [x] **失敗するテストを追加。** 固定公開は `port publish agent-workspace 127.0.0.1:3000:3000/tcp4 --json`、動的公開は `port publish agent-workspace 5173/tcp4 --json` を使用する。sbx の実測結果 `[{"action":"published","host_ip":"127.0.0.1","host_port":49153,"sandbox_port":5173,"protocol":"tcp4"}]` から `http://127.0.0.1:49153/` を返す。異なる２ポートは別の公開、同一ポートと既存の固定公開では再利用し、重複した publish がないことを確認する。
- [x] **失敗するテストを追加。** ID 不一致、動的公開時の停止状態、壊れた JSON、空のレスポンス、想定と異なる IP・プロトコル・VM ポート、範囲外のホストポートを拒否する。公開が作成された後にコマンド失敗または出力検証失敗したケースでも `releaseAll` は該当ポートを解除する。1 件目の解除が失敗しても残りを解除し、エラーを返す。
- [x] `node --test tests/preview-ports.test.ts` を実行し、新規テストが未実装で失敗することを確認する。
- [x] 上記インターフェースを実装する。既存の `inspectSandboxWithIdentity` と `readSbx` を再利用し、テストでは reader を差し替える。固定公開は停止状態からでも可能、動的公開は `running` を要求する。`sbx port ls agent-workspace --json` から同一ポートの既存 `127.0.0.1` / `tcp4` マッピングを照合し、実際の割り当て結果を URL に使う。IPv4 のみの spec をコマンド引数として組み立てる。
- [x] 解除対象は検査済みの VM ポートと spec を公開前に記録し、公開後の部分失敗でも追跡できるようにする。開始時に公開が空である既存条件のもと、`releaseAll` は実際のマッピングを照会して記録済みのポートだけを解除する。固定は `127.0.0.1:<port>:<port>/tcp4`、動的は `<port>/tcp4`（停止済みの非アクティブな自動割り当ても除去できる）を指定する。全解除を試み、失敗を集約する。任意の管理外マッピングは解除しない。
- [x] `node --test tests/preview-ports.test.ts` と `npm run typecheck` を実行し成功を確認する。
- [x] `git add -- scripts/mcp-tools/preview-ports.ts scripts/sandbox/sbx.ts tests/preview-ports.test.ts`、`git commit -m "feat: manage sandbox preview port mappings"`。

### Task 2: セッション専用 IPC と MCP Tool（当初の実装記録）

**Files:** Create `scripts/mcp-tools/preview-bridge.ts`, `scripts/mcp-tools/preview-mcp.ts`, `tests/preview-mcp.test.ts`; Modify `package.json`, `package-lock.json`, `pnpm-lock.yaml`.

**Interfaces:** `openPreviewBridge(publish: (port: number) => string | Promise<string>): Promise<{ socketPath: string; close(): Promise<void> }>`、`requestPreview(socketPath: string, port: number): Promise<string>`。MCP サーバーは `node scripts/mcp-tools/preview-mcp.ts <socketPath>` で起動し、`publish_preview` を一つだけ登録する。Task 1 の `parsePreviewPort` を両境界で再利用する。

- [x] `npm install --save-exact @modelcontextprotocol/sdk@1.32.3` と `pnpm import` を実行し、依存関係・lockfile を更新する。SDK の `Server`、`StdioServerTransport`、`ListToolsRequestSchema`、`CallToolRequestSchema`、テスト用 `Client`、`StdioClientTransport` を利用する。
- [x] **失敗するテストを追加。** 実ソケットの `requestPreview` を２件並行して呼び、順次 publish callback に渡され、各要求に対応する URL が返る。ディレクトリが共有外で mode `0700` 相当、閉鎖後の要求が拒否され、ソケットが消えることを確認する。不正なポート、HTTP メソッド、余分な入力では callback が呼ばれないことを確認する。
- [x] **失敗するテストを追加。** SDK の `StdioClientTransport` から実 MCP サーバーを起動し `listTools` が `publish_preview` のみを返すこと、`callTool` が `{port:5173}` で `http://127.0.0.1:49153/` を返すこと、無効な入力・ブリッジ閉鎖・publish エラーで `isError` を返すことを確認する。
- [x] `node --test tests/preview-mcp.test.ts` を実行し失敗することを確認する。
- [x] `openPreviewBridge`・`requestPreview` を実装する。macOS のソケットパス上限に収まるよう `/private/tmp` 直下に `mkdtemp` で固有ディレクトリを作成する。Node.js 標準 HTTP を使用し、Unix ソケットに `POST /<port>` を送る。成功時は URL、失敗時は HTTP エラーを返す。60 秒のソケットタイムアウトを設定する。publish は非同期の直列キューで一元化し、閉鎖時は新規受付を止めて既存ソケットを閉じ、処理中の要求が終了してからディレクトリを削除する。内部コマンドや環境情報をエラー応答に含めない。
- [x] MCP エントリーを実装する。ツールの JSON schema は `port` integer、minimum `1`、maximum `65535`、`required:["port"]`、`additionalProperties:false`。ツール説明に「起動済み VM 内の HTTP 開発サーバーを Mac の localhost に公開し、ブラウザ用 URL を返す。必要に応じて VM 内で `0.0.0.0` にバインドする」と記述する。`requestPreview` 以外のホスト操作を提供しない。stdout は MCP プロトコル専用。
- [x] `node --test tests/preview-ports.test.ts tests/preview-mcp.test.ts`、`npm run typecheck` を実行し成功を確認する。
- [x] `git add -- scripts/mcp-tools/preview-bridge.ts scripts/mcp-tools/preview-mcp.ts tests/preview-mcp.test.ts package.json package-lock.json pnpm-lock.yaml`、`git commit -m "feat: serve sandbox preview MCP tool over session IPC"`。

### Task 3: run / resume と終了処理への統合（当初の実装記録）

**Files:** Create `scripts/mcp-tools/preview-session.ts`; Modify `scripts/sandbox/session.ts`, `tests/session.test.ts`, `tests/fixtures/sbx.cjs`.

**Interfaces:** `openPreviewSession(expectedId: string, publish: (port: number) => string | Promise<string>): Promise<{ close(): Promise<void> }>` は Task 2 のブリッジとセッション専用 MCP を用意する。`close()` は重複して呼んでも安全であり、ブリッジ閉鎖、MCP 取り外し、登録の削除を試みる。追加の実機検証で、MCP 読み込み・取り外しともに VM が停止中でも実行でき、停止状態と同一 ID が保持されることを確認した。

- [x] **失敗するテストを追加。** CLI fixture に sbx のポート・MCP の状態を保存するスタブを追加する。`run` と `resume` の両方で、事前公開・MCP登録/読み込みが Codex 起動前、受付終了・MCP 取り外し・登録削除・公開解除・VM停止が終了時に実行されることを検証する。fixture の `run` から登録引数のソケットに接続し `publish_preview` 相当の要求を送り、実際に動的公開と URL 応答を検証する。引数は固有の登録名と `process.execPath`、`--dir REPOSITORY`、`scripts/mcp-tools/preview-mcp.ts,<socketPath>` のみに限定する。
- [x] **失敗するテストを追加。** 同時公開、セッション途中のネットワーク変更、Codex 異常終了、MCP 登録/読み込み失敗、個別の解除/取り外し失敗、GitHub 認証設定失敗の場合を検証する。失敗時も残る解除を試みて stop が選ばれること、元のエラーまたは集約エラーが返ること、管理対象 ID 不一致の場合は別 VM に変更を加えないことを確認する。OAuth や既存構成の検査違反の場合は MCP 登録されない。既存 CLI テストの固定 publish の引数と順序だけを新しい挙動に合わせて更新する。
- [x] `node --test tests/session.test.ts` を実行し失敗することを確認する。
- [x] `openPreviewSession` を実装する。ブリッジ作成後、セッションごとに `agent-preview-<UUID>` の固有名を生成する。`sbx mcp add <name> --command <process.execPath> --dir <REPOSITORY> --args scripts/mcp-tools/preview-mcp.ts,<socketPath>`、`sbx mcp load <name> --sandbox agent-workspace` を利用する。load と unload の直前に `inspectSandboxWithIdentity` で対象 ID を確認する。起動途中の失敗でも後始末を試みる。登録・ロード途中の失敗時は `sbx mcp ls --quiet` と対象 VM の inspect で固有名の登録・ロード状態を確認し、作成された登録だけを解除する。終了時はブリッジ閉鎖、`sbx mcp unload <name> --sandbox agent-workspace`、`sbx mcp rm --force <name>` を行う。登録・取り外しの失敗を黙殺しない。
- [x] `startSession` で `PreviewPorts(record.id)` を作り、既存の固定公開を `publishFixed` に置き換える（変数名 `publisher`）。OAuth・設定・事前公開の検査の後、GitHub 設定成功後に `openPreviewSession` の publish callback（非同期で `publisher.publishDynamic` を呼び出す） で専用 MCP をロードして Codex を開始する。公開処理は15秒のタイムアウトとセッションの AbortSignal に対応し、外部 stop と同じ専用ロックで直列化する。ネットワーク変化・割り込み検知を維持し、終了処理を `previewSession?.close()`、`publisher.releaseAll()`、既存の `sbx stop` の順に統一する。各段階の失敗でも残りを試みる。停止・解除前の識別子照合を行い、別 VM に対する処理は拒否する。既存 `prepareProfile` の `static none` 制約は維持する。
- [x] `node --test tests/session.test.ts`、`npm run format` を実施した上で `npm test`、`npm run typecheck`、`npm run lint` を実行し、全て成功を確認する。
- [x] `git add -- scripts/mcp-tools/preview-session.ts scripts/sandbox/session.ts tests/session.test.ts tests/fixtures/sbx.cjs`、`git commit -m "feat: scope preview MCP tools to sandbox sessions"`。

### Task 4: 利用方法と実機の受入確認

**Files:** Modify `README.md`; record results in `.scratch/preview-mcp/verification.md`.

**Interfaces:** 既存 `./sandbox.sh run` / `resume` と MCP Tool `publish_preview`。

- [x] README に `./sandbox.sh run`、VM 内の Vite の `npm run dev -- --host 0.0.0.0 --port 5173`、Codex への「確認用 URL を出して」の依頼例を記載する。動的 URL、複数公開、`--port` の継続利用、終了時解除を説明する。
- [x] Mac の共通 VM で事前ポート指定なしに `./sandbox.sh run` を起動し、既存の検証用 React アプリ（CRA なら `BROWSER=none HOST=0.0.0.0 PORT=3000 npm start`）を使って Codex に `publish_preview` を呼び出させる。返却された URL で Mac 側 HTTP 200 と期待する画面を確認する。同一ポート再要求、別ポート、`--port` による事前公開との共存も検証する。
- [x] Codex を終了し、公開が空、MCP が `static none`、VM が停止、公開 URL への接続不可、VM の ID と共有範囲・ポリシーが不変であることを確認する。`resume` できること、実機の中断時も後始末されることを確認する。検証用プロセスだけを停止し、既存会話・キャッシュ・プロジェクトは保持する。
- [x] `npm test`、`npm run typecheck`、`npm run lint` を再実行し、実機の結果、未検証項目を `verification.md` に記録する。
- [x] `git add -- README.md .scratch/preview-mcp/verification.md`、`git commit -m "docs: document and verify dynamic sandbox previews"`。

## 実装時の設計更新

ユーザーの指示で起動管理を `scripts/sandbox/`、MCP Tool を `scripts/mcp-tools/` に分割した。レビューで指摘された停止競合・ネットワーク監視の滞留に対応し、公開処理の非同期化、ブリッジの直列キューと終了待ち、外部 `stop` とのホスト側ロック、公開コマンドのタイムアウト・キャンセルを追加した。回帰テストで修正前の失敗と修正後の成功を確認した。詳細は [verification.md](verification.md)。

### 直接 HTTP MCP への方式変更

- [x] 現行 SDK の Streamable HTTP transport を管理プロセスで利用し、ホストのループバックに限定して起動する。セッション専用認証値と Host/Origin を検証し、ツール実行時に VM ID と名前を照合する。
- [x] `sbx mcp add --url --header --sandbox-identity-headers --skip-auth` で登録する。登録・読み込み・取り外し・削除を非同期実行し、登録失敗時に認証値がエラーに含まれないようにする。
- [x] 独自 IPC の `preview-bridge.ts` と別プロセスの起動を廃止し、既存の公開処理と外部停止とのロックを再利用する。終了時には受け付けを止め、実行中の公開を待ってからポートを解除する。
- [x] HTTP MCP クライアントを使ったテストと登録時のツール発見を含む CLI fixture を更新し、旧方式で失敗することを確認した上で新方式を実装する。
- [x] 全テスト（32件）、型チェック、lint、実機での公開・解除を検証して記録する。実機は同じ固定 Codex Kit の使い捨て VM を使用した。
