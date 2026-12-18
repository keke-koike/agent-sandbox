# 課題管理: ローカル Markdown

このプロジェクトの課題と仕様は `.scratch/` 配下で管理する。

## 配置と更新

- 機能ごとに `.scratch/<feature-slug>/` を作る。
- 仕様は `spec.md` に置く。
- 実装課題は `issues/<NN>-<slug>.md` に1件ずつ置き、01から採番する。
- 課題ファイルの冒頭付近に `Status:` を記載する。
  分類に使う値は `triage-labels.md` を参照する。
- コメントと会話履歴は、末尾の `## Comments` に追記する。

## スキルが課題の公開を指示した場合

上記の配置規則に従ってファイルを作成する。
必要なディレクトリも作成する。

## スキルが課題の取得を指示した場合

指定されたパスのファイルを読む。
番号だけ指定され、複数の機能に同じ番号がある場合は対象を確認する。

## Wayfinder の操作

- マップ: `.scratch/<effort>/map.md`。
  Notes、Decisions so far、Fog を記録する。
- 子課題: `.scratch/<effort>/issues/NN-<slug>.md`。
  01から採番し、本文に解決すべき問いを書く。
- 種別: `Type:` に research、prototype、grilling、task のいずれかを書く。
- 進行状態: Wayfinder の子課題では `Status:` に
  open、claimed、resolved を使う。
- 依存関係: `Blocked by: NN, NN` を冒頭付近に書く。
  依存先がすべて resolved なら着手できる。
- 次の課題: open で、依存関係が解消済みの課題を番号順に選ぶ。
- 着手: 作業前に `Status: claimed` に変更して保存する。
- 解決: `## Answer` に回答を追記し、`Status: resolved` に変更する。
  マップの `## Decisions so far` に要旨とリンクを追加する。
