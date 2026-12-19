# Docker Sandboxes 実機検証記録

2026-12-19、Apple Silicon Mac、sbx v0.57.0。

| 確認項目 | 結果 |
| --- | --- |
| Docker ログイン、ローカル VM 作成 | 成功。最初の全体ポリシーが未初期化だったため、既存 sandbox が0件であることを確認して `deny-all` を初期化した。 |
| 共有範囲 | 空白のあるパスの共有内読み書き、共有外ファイルと外部向き symlink の読み書き隔離を root のゲストプロセスでも確認。 |
| 専用プロファイル | 停止再開後のゲスト状態の保持、別 VM からの参照拒否、削除後のプロジェクト保持に成功。 |
| ホストへの通信 | 使い捨て VM でホストの HTTP 到達を対照として確認後に拒否。合成ホスト入口、Mac の IPv4 とグローバル IPv6 アドレス、合成 IP、IPv4-mapped IPv6、IPv6 loopback で拒否を確認。別 VM 内の HTTP 200 の対照経路を用意し、他 VM からの直接接続も拒否された。公開 npm・PyPI の取得に成功。上流プロキシを direct に設定後も再検証した。 |
| プレビュー | 明示した IPv4 localhost ポートで HTTP 200、WebSocket 101 とテキストフレームを確認。Mac の LAN アドレス・未指定ポートへの公開拒否、既に使われているポートの競合エラーを確認。 |
| 開発環境 | Codex kit に Node.js が不足。公式 Node.js 24.24.0、TypeScript 5.9.3、Python 3.13.5、Git 2.47.3 を組み合わせ、TypeScript のコンパイル・Node.js での実行・Python venv と公開パッケージ取得に成功。 |
| VM 内権限 | UID 1000、sudo 利用可能、専用 Docker CLI 29.10.2 を確認。許容方針は ADR 0004。 |
| 管理コマンド | 使い捨てプロジェクトで prepare の初回と再利用、status、cache-clear、stop、reset、対話型 run と resume が通過。対話画面で YOLO mode、会話選択、通常終了・Ctrl-C 後の停止とポート解除を確認。 |
| ChatGPT OAuth | ホスト側の共通 OAuth で実際の Codex CLI 接続に成功。ダミーの会話を実行後に停止し、同じ会話 ID を指定して再開し、以前の会話内容を再取得できた。 |
| 認証付き Git | ダミーの Git HTTP サーバーと sandbox scoped custom secret による認証。認証値が環境にないこと、clone・fetch・指定ブランチ fast-forward push、未認証・別リポジトリ・別 ref・タグ作成・削除・非 fast-forward の拒否を確認。一時的な localhost HTTP 認証設定とダミー secret は復元・削除済み。 |
| 単体テスト | プロジェクトの正規化・外部 symlink・ハードリンク・worktree・共通 Git 管理領域・alternates・保護ディレクトリ、run/resume の引数、認証不足時の拒否、ネットワーク変更時の停止、シェル起動時の引数と終了コードの伝達を対象とした17件が通過。 |

## 実装上の判明事項

- sbx v0.57.0 は `::ffff:0:0/96` を `0.0.0.0/0` の拒否に正規化するため、IPv4-mapped IPv6 は実際の接続で検証している。
- UDP 外向き通信は既定で無効。公開 TCP 通信を許可する。
- 上流プロキシが名前解決する場合、CIDR 拒否が適用されないことが CLI の説明で判明した。既存 sandbox が0件の状態で `proxy.sandbox=direct` を設定した。
- `--skills off`、`--static-mcp none` の指定を利用し、SSH agent はホスト側の固定ソケット設定を調べ、クライアント環境から `SSH_AUTH_SOCK` を除いて実行する。
- 実際に使う公式 Codex kit の digest は `sha256:b9de8fb8388d7d8bbf13b46274d3e1df3819fe0d1037d9b53a4d7a2f5cf83cab`。

## 残る検証

- OAuth の長期間の更新。
- 実際の Git ホスティングでの認証付き運用。ダミー Git サーバーで認証プロキシとサーバー側制限の組み合わせは確認済み。登録対象のリポジトリは未指定。
- 別の物理 LAN 機器を使った対照検証、実際のネットワーク切り替え中の状態遷移、強制終了後の回復。ネットワーク変更時の停止処理は単体テストで確認済み。
- リソースのディスク上限。sbx v0.57.0 のローカル create に容量上限を設定するオプションがない。

## TypeScript 移行後の検証（2026-12-19）

- Node.js 24.14.0 で型チェックと5件のテストが通過。共有範囲、Git 管理領域、OAuth 不足時の拒否、run/resume、ポート解除、ネットワーク変更による停止を対象とした。
- 使い捨てプロジェクトを使用した prepare の初回と再利用、status、refresh-network、stop、reset が通過。ネットワーク再検証でホストへの接続拒否、公開レジストリへの接続、別 VM のサービスへの接続拒否を確認し、作成した全 sandbox を削除した。
- 実際の Codex 対話セッションと Git 認証の再検証は未実施。

## 専用プロファイル管理処理の集約後の検証（2026-12-19）

- sbx v0.57.0 の実機で使い捨ての許可プロジェクトを作成し、初回と再利用の prepare、status、cache-clear、stop、refresh-network を確認。Node.js 24.24.0、npm 11.21.3、Python 3.13.5、Git 2.47.3、TypeScript 5.9.3、Codex CLI 0.177.4 が利用できることを確認した。
- refresh-network ではホストへの TCP 接続拒否、公開 npm・PyPI への接続、別 VM 内の HTTP サービスへの接続拒否を確認した。
- run で ChatGPT OAuth を使用して Codex を起動し、テスト用メッセージへの応答と YOLO mode を確認。起動中の status、指定ポートの IPv4 localhost 公開、通常終了時のポート解除と VM 停止を確認した。
- resume で同じ会話を再開し、保存済みの応答を表示できた。管理ロックを保持したセッションに対する別プロセスからの status と stop が成功し、セッションの終了後にポートが解除され、VM が停止したことを確認。外部停止時の resume の終了コードは 1 だった。
- 明示確認のない reset は終了コード 1 で拒否され、--yes を指定した reset は成功。許可プロジェクトの検証ファイルが保持され、登録情報と検証用 sandbox がすべて削除されたことを確認した。
- 追加した管理操作の拒否・ロック保持中の照会と停止のシナリオを含む11件の自動テスト、型チェック、Lint が通過。実際の Git ホスティングでの認証付き運用は今回の検証対象外。
