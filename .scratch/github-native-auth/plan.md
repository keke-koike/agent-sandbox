# GitHub 標準認証への移行 Implementation Plan

> 実装は既存の CLI とテストを更新し、使い捨て VM と実際の検証用リポジトリで動作確認する。

**Goal:** 共通 VM から標準の HTTPS Git と GitHub CLI で push・PR 作成を行えるようにする。

**Architecture:** GitHub の権限と sbx の共通 VM 限定 secret を利用する。独自の Git 代行役、通信形式、許可リスト管理を削除する。

**Tech Stack:** Node.js 24、TypeScript、Docker Sandboxes v0.57.0、GitHub CLI、Git。

**Spec:** `.scratch/github-native-auth/spec.md`

## Global Constraints

- 既存の共通 VM、workspace、会話・キャッシュ、通信隔離を維持する。
- 認証情報はホスト側で登録し、VM のファイルや共有プロジェクト設定へ保存しない。
- グローバル認証の許容範囲は OpenAI、共通 VM 限定の認証は OpenAI と GitHub とする。

## Review Focus

- GitHub 未登録時にも通常の起動・再開が可能。
- VM 限定の GitHub secret が許容され、他の追加認証やグローバル GitHub secret が拒否される。
- ネットワーク変更時の停止とポート解除を維持する。
- 既存 VM の GitHub CLI を利用できるようにし、リポジトリの SSH remote を共有設定を改変せず HTTPS として扱えるようにする。
- トークンの値の秘匿と許可・未許可リポジトリへのアクセスを実機で確認する。

## Task 1: 認証経路の実機確認

- [x] 固定 Codex kit の使い捨て VM で GitHub CLI、VM 限定の GitHub secret、HTTPS 認証の前提を確認する。
- [x] 検証用リポジトリと Fine-grained PAT で push と PR 作成を確認する。

## Task 2: 管理 CLI の簡素化

**Files:** `scripts/profile.ts`, `scripts/sandbox.ts`, `scripts/session.ts`, `scripts/sbx.ts`, `tests/session.test.ts`, `tests/fixtures/sbx.cjs`, `scripts/git-*.ts`, `tests/git-delegate.test.ts`, `tests/fixtures/git.ts`。

- [x] CLI テストに VM 限定 GitHub secret の許容、グローバル GitHub secret および他の secret の拒否、Git 管理コマンドの廃止を追加し、現行実装で失敗を確認する。
- [x] `checkOpenAiCredentialsOnly` をスコープごとの認証名確認へ変更する。既存の共通 VM の起動には GitHub secret の存在を必須にしない。
- [x] Git 管理コマンド、許可リスト、Git 代行セッション処理、関連4ファイルと専用テストを削除する。既存 VM の GitHub CLI と HTTPS クライアントを用意する経路を追加する。
- [x] `npm test`、`npm run typecheck`、`npm run lint` を実行する。

## Task 3: 利用手順と移行

**Files:** `README.md`, `GLOSSARY.md`, `.scratch/github-native-auth/spec.md`。

- [x] GitHub 側のアクセス対象と権限の設定、sbx への登録、VM での git push と gh pr create、設定変更・有効期限切れの扱いを記載する。
- [x] 実機で確認できた範囲と未確認事項を記録する。
