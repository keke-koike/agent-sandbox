# sbx 標準の GitHub 認証への移行

## 目的

共通 VM 内でエージェントが GitHub への push と PR 作成を行えるようにする。認証情報は sbx のホスト側管理を利用し、独自の Git 代行役と許可リストの保守を廃止する。

## 方式の比較

- 現行の Git 代行役を維持する。既存の個人 SSH 鍵と厳密な操作制限を利用できる。PR 作成には別途 API 認証と実装が必要になる。
- sbx の GitHub service secret と対象リポジトリを限定した Fine-grained PAT を利用する（採用方針）。通常の Git HTTPS 認証と GitHub CLI を利用できる構成を目指す。リポジトリへの権限は GitHub で管理する。

## 変更方針

- GitHub 側でアクセス対象を選択し、Contents と Pull requests の read/write 権限を設定したトークンを共通 VM に限定して登録する。認証値は sbx のホスト側ストアへ入力する。
- 管理 CLI は共通 VM に限定した `github` secret を許容し、グローバル secret の制約とその他の追加認証情報の拒否を維持する。
- VM に GitHub CLI と Git の HTTPS 認証を用意する。固定 Codex kit と sbx v0.57.0 で標準認証の動作を確認する。共有されるプロジェクトの Git 設定を一括変更しない。
- GitHub 側で許可対象を管理するため、`git-allow`、`git-revoke`、`git-list`、Git 代行の4ファイルとセッション内の代行起動処理を廃止する。現時点でローカルの Git 許可リストは存在しない。
- 既存 VM の会話・キャッシュと共有ファイルを維持する。ホスト・LAN の通信制限、SSH agent の転送防止、共有範囲の検査を維持する。

## 権限に関する設計変更

Fine-grained PAT の Contents、Pull requests の書き込み権限は、push と PR 作成のほか、対象リポジトリ内の関連する API 操作にも利用できる。従来の代行役による fast-forward の強制やタグ・ブランチ削除の拒否は GitHub 側のルールに依存する。対象リポジトリで利用可能なブランチ・タグ保護と bypass 設定を確認する。

## 検証

- 管理 CLI のテストを更新し、共通 VM 限定の GitHub secret が許容され、グローバル GitHub secret と管理外の認証が拒否されることを確認する。
- npm test、typecheck、lint を実行する。
- 使い捨て VM と明示的に許可された検証用 GitHub リポジトリで、資格情報の値の秘匿、HTTPS push、PR 作成、許可外のリポジトリへのアクセス拒否を確認する。トークンの値をリポジトリ、ログ、会話に書き込まない。
- 実際の認証を検証するには GitHub で発行された検証用トークンが必要。実機で代替方式を確認してから実運用に移行する。

## 検証状況

- 固定 Codex kit と sbx v0.57.0 の使い捨て VM で `gh`、VM 限定の GitHub secret、`gh auth setup-git`、Git の credential helper が認証用プレースホルダーを返すことを確認した。ダミーの認証情報と検証 VM は削除した。
- 使い捨て VM で実際に Codex を起動し、セッション内でも Git credential helper が `GH_TOKEN` と一致するプレースホルダーを返すことを確認した。
- GitHub CLI の設定中にネットワークが変化した場合、終了しない設定プロセスを強制停止してポートを解除し、VM を停止する回帰テストを追加した。
- SSH URL の HTTPS 変換は一時 Git 設定で繰り返し適用しても重複しないことを確認した。
- 18件のテスト、型チェック、lint が通過した。
- 共通 VM に実際の GitHub secret が登録されたことと GitHub API の認証成功を確認した。初回の HTTPS push は Contents の書き込み権限不足で 403 となった。トークンの対象は所有する全リポジトリで、Contents の Read and write 追加後に dry-run が成功した。
- 共通 VM の一時作業ディレクトリで実際に HTTPS push、ドラフト PR 作成・参照を確認した。所有外の公開リポジトリへの push の dry-run は拒否された。検証用 PR を閉じ、検証用ブランチと一時ディレクトリを削除して共通 VM を停止した。

## 参考資料

- [Docker Sandboxes の GitHub 認証](https://docs.docker.com/sandboxes-cli/workflows/authentication/)
- [GitHub Fine-grained PAT](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens)
- [GitHub Rulesets](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/available-rules-for-rulesets)
