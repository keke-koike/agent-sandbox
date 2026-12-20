# 共通エージェント隔離環境 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 固定共有範囲 `workspace/` を持つ単一 VM で Codex を利用し、Mac 側で作業内容を確認・編集できるようにする。

**Architecture:** VM の管理単位を固定し、プロジェクトのパス依存を除去する。Git 代行役はセッション開始時のホスト側許可リストから接続先を選択し、既存の bundle による安全な push を利用する。

**Tech Stack:** Node.js 24、TypeScript、Node test runner、Docker Sandboxes (sbx)、Git。

**Spec:** `.scratch/shared-workspace/spec.md`

## Global Constraints

- 固定共有ディレクトリ `workspace/` と sandbox 名 `agent-workspace` を使用する。
- ホスト配置・認証情報・MCP・通信制限・localhost ポート公開・既存 Git push 制限を維持する。
- 旧 VM・登録情報・作業データを保持する。旧 Git 許可先は新リストに自動登録しない。
- Node.js 24 以降と既存ライブラリを利用する。関連するテストの追加・更新を先行する。
- 旧共有データの実際の移動は旧 VM の停止と移行条件の確認後に行う。実機の既存 VM を削除しない。

## Review Focus

- 固定共有ディレクトリが管理領域へのシンボリックリンクに置き換えられた場合は拒否する（Task 2）。
- Git push の要求に未登録リポジトリや接続先 URL を与えても別のホストへ接続しない（Task 1）。
- 許可先を変更・リセットした後も意図した許可だけが残る（Task 2）。
- 旧 VM の停止に失敗したり、旧 VM の識別子が異なったりする場合は移行を行わない（Task 3）。
- 移行元・移行先への同時格納、移動で壊れるリンク・Git 管理ファイルはデータを失わずに拒否する（Task 3）。

---

### Task 1: Git 代行役の複数リポジトリ対応

**Files:** `scripts/git-protocol.ts`, `scripts/git-repository.ts`, `scripts/git-client.ts`, `scripts/git-delegate.ts`, `scripts/session.ts`, `scripts/profile.ts`, `tests/git-delegate.test.ts`, `tests/session.test.ts`。

**Interfaces:**

- Produces `validateRepository(repository: string): string`（`OWNER/REPO` 形式の検査と正規化）、`encodePushRequest(repository: string, branch: string, bundle: Buffer): string`、`decodePushRequest(request: unknown): { repository: string; branch: string; bundle: Buffer }` in `git-protocol.ts`。
- Produces `serveGitRequests(targets: ReadonlyMap<string, GitPushTarget>, child: ChildProcessWithoutNullStreams, signal: AbortSignal): Promise<{ done: Promise<void> }>` と `startGitDelegate(name: string, repositories: readonly string[], sessionSignal: AbortSignal)` in `git-delegate.ts`。
- `startSession` の既存引数を維持し、第2引数の登録情報に `gitRepositories: readonly string[]` を渡す。Task 2 まで現行プロファイルの単一許可先を配列へ変換する。

- [ ] 既存の Git 代行テストを複数接続先に拡張し、許可済みの二つのローカル bare リポジトリに独立して push できることを確認する。さらに未登録の repo、URL 形式の repo、余分な `remote` / `force` があるリクエストに対し `{ ok: false }` が返ること、送信先に未許可の ref が増えないことを確認する。linked worktree のテストに `origin` の URL を登録し、現在の push に対応する repo 名が送られることを確認する。HTTPS URL と SSH URL、明示 `pushurl` の優先、複数 URL の拒否をカバーする。
- [ ] `node --test tests/git-delegate.test.ts` を実行し、新しい契約のテストが現行実装で失敗することを確認する。
- [ ] `git-protocol.ts` に repo 検証、GitHub origin URL の解析（`repositoryFromPushUrls(urls: readonly string[]): string`）と repo 付きメッセージ形式を実装する。`git-client.ts` では現在の repo の origin を Git の設定から読み、既存の bundle と共に送る。ホストと VM で共用する解析は既存の同梱プロトコルへ置き、ゲストの Git URL をホスト上の Git の remote として直接使用しない。
- [ ] `git-delegate.ts` ではホストで許可された repo 名から接続先の Map を構築する。受信メッセージを検証して Map を検索し、見つかった接続先にだけ `pushGitBundle` を呼び出す。`pushGitBundle(target: GitPushTarget, request: unknown, signal?: AbortSignal)` は既存の ref と bundle の検査を維持する。`git-repository.ts` の origin 検査も共通解析を利用する。`session.ts` はリストが空のとき代行を起動しない。`profile.ts` は Task 2 まで既存の許可先を配列化して渡す。
- [ ] `node --test tests/git-delegate.test.ts tests/session.test.ts`、`npm run typecheck` を実行し成功を確認する。
- [ ] 対象ファイルを整形してコミットする。`git commit -m "refactor: route Git delegation by allowed repository"`。

### Task 2: 単一 workspace VM とホストの Git 許可リスト

**Files:** `scripts/project.ts`, `scripts/profile.ts`, `scripts/sandbox.ts`, `scripts/session.ts`, `scripts/git-repository.ts`, `tests/project.test.ts`, `tests/session.test.ts`, `tests/fixtures/sbx.cjs`。

**Interfaces:**

- Consumes Task 1 の `validateRepository`、`startSession` の `gitRepositories`、複数リポジトリ対応代行役。
- Produces `WORKSPACE_DIRECTORY = join(REPOSITORY, "workspace")`、`SANDBOX_NAME = "agent-workspace"`、`validateWorkspace(): string` in `project.ts`。検査ロジックは `validateWorkspaceDirectory(directory: string): string` で再利用できるようにし、公開 CLI では固定ディレクトリだけを使用する。
- Produces `ProfileOperation` の `path` を持たない既存8操作と `{command: "git-allow" | "git-revoke"; repository: string}`、`{command: "git-list"}`。`Profile` を `{ id: string; workspace: string; networks: string[]; policy: unknown }` に変更する。
- Git 許可リストは `.profiles/git-repositories.json` に正規化済み repo 名の配列として記録する。保持される `.profiles/agent-<hash>.json` の `gitRepository` は旧許可先として別表示する。

- [ ] `tests/project.test.ts` を更新し固定共有範囲内の複数 repo、相対リンク、Git worktree の管理データを検査できること、共有範囲外へのリンクや Git 参照、ハードリンク、特殊ファイル、`workspace/` 自体のシンボリックリンクを拒否することをテストする。既存のパス解決の境界テストを維持する。
- [ ] `tests/session.test.ts` の CLI fixture を固定 `workspace/` と `agent-workspace` に変更し、全8操作がパスなしで動くこと、余分なパスを拒否すること、既存の VM 識別子・マウント・ポリシー・ネットワーク・ポート・認証制限が機能することを確認する。`run`/`resume` の `--workdir` が固定共有ルートになることを検証する。Git 許可の登録・重複登録・拒否・一覧・解除と、旧許可先は表示されるが新しい許可にはならないこと、許可リストなしでブリッジが起動しないこと、リセット時の作業ファイル・許可リスト保持を追加する。
- [ ] `node --test tests/project.test.ts tests/session.test.ts` を実行して固定構成のテストが失敗することを確認する。
- [ ] `project.ts` の共有範囲検査を固定ディレクトリ向けに変更する。`profileName` と任意の共有パス指定の処理を除去する。`profile.ts` の `executeProfileOperation(operation: ProfileOperation)` が固定登録ファイル・固定 VM を使用するよう変更する。固定名の既存・未登録 VM の照合、ポリシー検査、排他処理とリセットのスコープを保つ。
- [ ] `sandbox.ts` の CLI から PATH と `--git`/`--no-git` を削除し、`git-allow OWNER/REPO`、`git-revoke OWNER/REPO`、`git-list` を追加する。`profile.ts` の管理ロック内で許可リストを検証して読込み、更新時は既存の原子的なファイル書き換え方式を再利用する。許可リストの設定だけで VM を作らない。セッション開始時のリスト内容を `startSession` へ渡す。`session.ts` は `sbx run --name agent-workspace --workdir <fixed workspace>` を使用する。
- [ ] `node --test tests/project.test.ts tests/session.test.ts tests/git-delegate.test.ts`、`npm run typecheck` を実行し成功を確認する。
- [ ] 対象ファイルを整形してコミットする。`git commit -m "refactor: use one managed workspace sandbox"`。

### Task 3: 既存 workspace の安全な移行と利用手順

**Files:** `scripts/project.ts`, `scripts/profile.ts`, `tests/project.test.ts`, `tests/session.test.ts`, `tests/fixtures/sbx.cjs`, `.gitignore`, `README.md`, `GLOSSARY.md`。

**Interfaces:**

- Consumes Task 2 の `validateWorkspaceDirectory`、固定 VM 情報と管理ロック。
- Produces `prepareWorkspace(): string` in `project.ts`。既存 `projects/` がなければ固定共有範囲を作成し、既存データがある場合は移行条件を検査し、移動後の共有範囲を検査する。これを呼ぶ前に `profile.ts` が登録済み旧 VM の停止を確認する。

- [ ] CLI テストで登録済み旧 VM が稼働中なら識別子を確認して先に停止すること、旧 VM の停止失敗・識別子不一致で作業データを移動しないこと、旧 VM とその記録の削除を呼ばないことを追加する。旧プロファイルを検出できるようスタブの `ls` / `inspect` / `stop` を拡張する。
- [ ] 移行テストを追加し、`projects/` の中の既存ファイルが `workspace/` に移動すること、移行先に既存データがある場合は両側のデータを保持して失敗すること、既存の絶対パスシンボリックリンクや Git の管理参照が移動で壊れる場合は旧配置が保持されること、再実行時に既存の `workspace/` を使えることを検証する。外部のプロジェクトには操作を行わないことを確認する。
- [ ] `node --test tests/project.test.ts tests/session.test.ts` を実行し、新規移行ケースが失敗することを確認する。
- [ ] `profile.ts` に旧 VM の識別子照合・停止処理を実装し、管理ロック内で移行前に実行する。`project.ts` の `prepareWorkspace` は通常ディレクトリ以外の移行元と移行先、共有範囲外の参照を拒否する。旧ルートに依存する絶対参照（シンボリックリンク、`.git` ファイル、`commondir`、`alternates`、linked worktree の `gitdir`）を移動前に検査する。既存の移行先との上書きを行わず、同一ファイルシステムの rename 後に固定範囲を再検査し、失敗時は旧配置へ戻す。新規作成と再実行は既存データを保持する。
- [ ] `.gitignore` に `/workspace/` を追加し旧 `/projects/` を保持する。README と GLOSSARY を起動例・LazyGit から参照できる配置・Git 登録手順・許可範囲の考え方・移行と旧 VM の保存・リセット対象・ネットワーク再検証に合わせて更新する。削除された ADR へのリンクは設計書への参照に更新する。
- [ ] `npm test`、`npm run typecheck`、`npm run lint` を実行し全て成功を確認する。`git diff --check` を実行する。
- [ ] 対象ファイルを整形してコミットする。`git commit -m "refactor: migrate existing projects into the shared workspace"`。

### 全体検証

- [ ] 旧 VM を削除せず、実環境で初回準備と作業データの移行を確認する。旧 VM の停止・移行元と移行先・新規 VM のマウントを照合する。実機の操作権限や OAuth の制約があれば、その項目を報告する。
- [ ] 実機でパス指定なしの起動・再開、`workspace/` 内の複数ファイルの参照とホストへの同期、ポート公開と終了時解除、通信隔離を確認する。既存のテスト用ネットワーク検証を利用する。実リポジトリへの push は検証用の明示許可先がある場合に限定する。
- [ ] コードレビューを実施し、設計と実装の差異を解消する。最終状態でテスト・型検査・lint を再実行し、確認済みの事項と未確認の実機項目を報告する。
