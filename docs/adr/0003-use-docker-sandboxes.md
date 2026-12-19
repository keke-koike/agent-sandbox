# Docker Sandboxes の standalone CLI を実行基盤に採用する

許可プロジェクトごとの専用プロファイルには Docker Sandboxes の名前付きローカル sandbox を使用する。VM の作成・停止・再開、プロジェクトの共有、通信ポリシー、プレビュー、Codex の実行・状態管理など、既製の `sbx` が備える機能を活用して独自実装と保守の範囲を減らす。

## Considered Options

- Colima と Docker コンテナによる独自構成は、権限・通信制御・Git 認証の設計を細かく管理できる一方、隔離環境のライフサイクルやネットワーク境界を自作する負担が大きい。
- Lima 直接利用でも VM の共有・起動管理を活用できるが、Codex の実行、権限・認証・通信制御の統合が必要になる。

## Consequences

専用プロファイルの管理単位は引き継ぐ。Colima を使う [従来の判断](0001-project-specific-colima-profiles.md) はこの判断で置き換える。`sbx` の既定の VM 内権限、ChatGPT 認証の分離、Git 代行役と Git の操作制限は別途検討する。これらの検討を通じて既に承認された保護要件の扱いを確定し、実機で確認した上で通常運用へ進む。

2026-12-19: 権限・認証分離は [ADR 0004](0004-sbx-permissions-and-credentials.md) で確定した。

比較結果は [実行基盤の比較調査](../../.scratch/colima-agent-sandbox/runtime-research.md) に記録した。
