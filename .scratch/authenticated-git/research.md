# 認証付き Git の調査

2026-12-19、Docker Sandboxes standalone CLI v0.57.0、対象は公開リポジトリ [keke-koike/hello](https://github.com/keke-koike/hello)、ホストの認証方式は SSH 秘密鍵。公式の Docker・GitHub・Git の資料と、このプロジェクトの設計・過去の検証記録を確認した。

## 現在の設計と検証状況

[ADR 0002](../../docs/adr/0002-delegate-authenticated-git-operations.md) の目的は Git 認証情報の値をエージェントから秘匿し、Git 代行役が許可された操作だけを行うことである。[ADR 0004](../../docs/adr/0004-sbx-permissions-and-credentials.md) はこの目的を sbx の認証プロキシと Git サーバー側制限で実現する方針を採った。許可する操作は対象リポジトリの取得および既存の作業用ブランチの fast-forward 更新に限られる。実サーバーでの許可操作・拒否操作の確認が通常運用の前提である。

- Git 履歴の `54fc3d1:.scratch/sbx-agent-sandbox/verification.md` では、ダミーの HTTP Git サーバーで専用プロファイルに限定した custom secret の値の秘匿、clone・fetch・指定ブランチへの fast-forward push、未認証・別リポジトリ・別 ref・タグ作成・削除・非 fast-forward の拒否を実機確認している。実際の Git ホスティングサービスでの検証は未了。
- 現行の [scripts/sbx.ts](../../scripts/sbx.ts) はホスト SSH agent の転送防止と OpenAI 以外の secret の拒否を備える。[scripts/profile.ts](../../scripts/profile.ts) は共通 secret、プロキシの直接接続および平文認証の無効化を確認し、[scripts/session.ts](../../scripts/session.ts) は専用プロファイルの追加 secret を確認する。
- sbx v0.57.0 はローカルでバージョンと CLI ヘルプを確認済み。公開公式資料も v0.57.0 を 2026-12-16 のリリースとして掲載している。 [Docker release notes](https://docs.docker.com/sandboxes-cli/release-notes/)

## 認証情報の秘匿と利用範囲

### SSH agent forwarding（今回の対象）

sbx は既定でホストの SSH agent ソケットを転送する。v3 kit では該当する実行 phase が `ssh-agent@1` を要求する必要もある。秘密鍵はホスト内に残るが、sandbox 内の任意のプロセスから agent に署名処理を依頼できる。普段利用する GitHub アカウントの SSH 鍵が入った agent を転送した場合、そのアカウントの権限が適用されるリポジトリへ接続できる。 [Docker SSH agent](https://docs.docker.com/ai/sandboxes/configuration/credentials/)、[Docker isolation](https://docs.docker.com/sandboxes/security/isolation/)

GitHub の deploy key は一つのリポジトリへの SSH アクセスに限定でき、GitHub REST/GraphQL API には使えない。書き込み有効な deploy key はそのリポジトリで広い操作を実行できるため、ref 制限は別途必要になる。今回の対象に限った SSH 認証を実現するには、対象リポジトリ専用の deploy key だけを入れた独立した SSH agent をホストに作り、そのソケットを該当の専用プロファイルへ選択的に転送する構成が候補となる。 [GitHub deploy keys](https://docs.github.com/en/authentication/connecting-to-github-with-ssh/managing-deploy-keys)、[GitHub compromised runners](https://docs.github.com/en/actions/concepts/security/compromised-runners)

具体的な構成と検証案は以下のとおり。

- ユーザーが共有範囲外のホストに対象リポジトリ専用の SSH 鍵を生成し、公開鍵を GitHub の対象リポジトリの deploy key に登録する。push が必要なら Allow write access を有効にする。通常のホスト Git で使う SSH 鍵への変更は不要。
- OpenSSH の `ssh-agent -a <専用ソケット>` と `SSH_AUTH_SOCK=<専用ソケット> ssh-add <専用鍵ファイル>` で独立した agent を作成する。パスフレーズがある場合はホストの tty で入力する。agent の鍵の存在と選択は公開鍵のフィンガープリント（`ssh-add -l`）で確認できる。専用 agent には対象の deploy key 一個だけを保持させる。鍵ファイルとソケットの親ディレクトリは共有範囲外に置く。 [OpenSSH ssh-agent](https://man.openbsd.org/ssh-agent)、[OpenSSH ssh-add](https://man.openbsd.org/ssh-add)
- sbx の `ssh.agentSocketPath` を空にしておけば、その sandbox を作成・開始・join するクライアントの `SSH_AUTH_SOCK` が転送対象になる。固定ソケットの設定は全 sandbox に作用するため、該当の専用プロファイルだけに選択的にソケットを渡す方式を用いる。実際の Codex kit の権限要求と create・run・resume・exec のソケット適用挙動、停止後・別 sandbox への転送がないことを確認する。通常のホスト agent の環境変数を除く現行処理は認証を登録していない専用プロファイルでも維持する。 [Docker Git workflows / SSH agent](https://docs.docker.com/sandboxes-cli/workflows/git/)
- ゲストから `git@github.com:keke-koike/hello.git` を指定して SSH Git を利用する。GitHub の公開ホスト鍵を確認した上で `ssh -T git@github.com` で認証主体を確認できる。この確認だけではリポジトリ・ref の権限は確認できないため、実際の Git 通信も必要。 [GitHub SSH connection test](https://docs.github.com/en/authentication/connecting-to-github-with-ssh/testing-your-ssh-connection)
- OpenSSH の `ssh-add -t` は agent 内の鍵の利用期限、`ssh-add -h` は SSH 接続先のホストと経路を制約できる。destination constraint の sbx 転送での互換性は未検証。GitHub 内のリポジトリ名は SSH 接続先のホストとは独立しているため、destination constraint で GitHub 内の一つのリポジトリに限定することはできない。OpenSSH の制限を追加する場合も GitHub の deploy key と ruleset が必要。 [OpenSSH ssh-add](https://man.openbsd.org/ssh-add)
- forwarding の利用者は秘密鍵を読み出せなくても署名処理を要求できる。他のホストへの署名要求、agent ソケットを別方向に中継する経路、agent 内の鍵操作の可否も使い捨て agent で確認する。OpenSSH の文書では、使用される転送方式によってリモートクライアント識別が異なり得るとされている。 [OpenSSH ssh-agent](https://man.openbsd.org/ssh-agent)
- sbx の通信ポリシーは宛先ホストとポートを制御できる。SSH では Git のリポジトリパスや ref を HTTP method/path ルールで制限できない。GitHub の SSH は通常のポート 22 以外にも `ssh.github.com:443` があるため、通信制限を設計するなら代替接続経路も考慮する。 [Docker local network policy](https://docs.docker.com/ai/governance/local/)、[GitHub SSH over HTTPS port](https://docs.github.com/en/authentication/troubleshooting-ssh/using-ssh-over-the-https-port)

現在の ADR 0004 は sbx の HTTP 認証プロキシを採用する方針で、既存実装は SSH agent 転送を避ける。この SSH 方式を採用する際には、秘密鍵の専用化・選択的転送・サーバー側制限を確認した上で設計判断の更新が必要となる。

### 既存の個人 SSH 鍵をホストで使う Git 代行役（比較）

個人の SSH 鍵を新設せず既存認証で push する方法として、ホストの信頼された Git 代行役に対象 repo/ref を固定した操作だけを依頼する方式がある。[ADR 0002](../../docs/adr/0002-delegate-authenticated-git-operations.md) の目的に沿い、SSH agent ソケットは共有しない。

- 信頼された専用ホスト作業領域の bare Git リポジトリに、sandbox の作成した Git bundle などをデータとして受け入れる。Git は bundle の形式・前提コミットを検査する `git bundle verify` を提供し、bundle から fetch 可能。ホストに取り込む前にサイズ、ref、データ型を確認し、任意のパスを受け付けない。 [Git bundle reference](https://git-scm.com/docs/git-bundle)
- 代行役は信頼する Git 実行ファイル・環境・config・hooks・SSH 接続設定を管理し、共有範囲内の `.git/config` や hooks、そのリポジトリ内の実行ファイルを読み込む形で認証付き Git を実行しない。Git の `core.hooksPath` 等の設定は Git 実行時のプログラム実行を変え得る。 [Git config](https://git-scm.com/docs/git-config)、[Git hooks](https://git-scm.com/docs/githooks)
- ホスト側であらかじめ登録した repo（`git@github.com:keke-koike/hello.git`）・完全一致の許可 ref と、検証したコミット OID のみを使用する。ゲストから shell コマンド、remote URL、refspec、config、環境変数をそのまま受け付けない。作業用 ref の存在と remote 最新 OID の祖先関係を検証した上で force なしで push し、Git サーバー側の競合検出・ruleset も利用する。 [Git push](https://git-scm.com/docs/git-push)
- 個人 SSH 鍵はホストの代行役だけが使い、ゲストへ鍵やソケットを共有しない。ユーザーがホストから一度だけ push する場合も同じ信頼境界に沿う。繰り返しの仕組みを実装する場合には、連携入口の認証・入力検査・データ取り込み・競合・停止時の中断・悪意ある config/hook や別 remote の拒否を検証する必要がある。

この方式も現行 ADR 0004 の HTTP 認証プロキシに代わる設計判断となる。対象が公開リポジトリで既存ローカルプロジェクトを push する一回の運用である場合、信頼されたホスト側での明示的な初回 push は agent 転送の追加を必要としない。継続的かつ自律的な push を許可する要望がある場合は、専用 deploy key と SSH agent、または対象操作だけ受理するホスト Git 代行役のいずれを採るか決める。

### HTTPS と sbx の認証プロキシ（比較）

ビルトインの GitHub service secret は `sbx secret set github --sandbox NAME` の形式で専用プロファイルに限定可能であり、ホストの秘密値を HTTPS ヘッダーに注入する。動的解決には `--command` や `--ref` を利用できる。ホストの `gh auth token` をそのまま使う場合には既存 token のリポジトリ権限の範囲を確認する必要がある。ビルトイン service は `github.com`、`api.github.com` 等複数ドメインに作用する。Custom secret は宛先とヘッダーを選択できるが experimental であり、Git の Basic 認証との互換性は未検証。 [Docker Credentials](https://docs.docker.com/sandboxes-cli/configuration/credentials/)、[Host credential sources](https://docs.docker.com/sandboxes-cli/configuration/credentials/secret-sources/)、[sbx secret set-custom](https://docs.docker.com/reference/cli/sbx/secret/set-custom/)

## GitHub のサーバー側制限

### 認証主体の選択肢

| 候補 | 対象リポジトリの限定 | 利用に必要な追加条件 |
| --- | --- | --- |
| 既存のホスト GitHub CLI OAuth / classic PAT | 対象の権限・scope 次第。classic PAT は利用者がアクセスできる広い範囲を持つ | 対象リポジトリへの限定を確認できなければ運用不可 |
| Fine-grained PAT | 対象リポジトリを選択し、Contents の write を設定可能 | トークン発行ユーザーの権限、ruleset の bypass が適用される範囲、組織による承認、利用期限を確認 |
| GitHub App の installation access token | 対象リポジトリ・Contents の write を限定可能。専用の認証主体。token は1時間で失効 | App の作成・インストールとホスト側での自動更新処理、ruleset の bypass 除外を確認 |
| 書き込み可能な deploy key | 一つのリポジトリ | 専用 SSH agent の制御が必要。ref 制限と bypass を別途確認 |

出典 [GitHub PAT](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens)、[GitHub App installation authentication](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/authenticating-as-a-github-app-installation)、[GitHub App permissions](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/choosing-permissions-for-a-github-app)、[Deploy keys](https://docs.github.com/en/authentication/connecting-to-github-with-ssh/managing-deploy-keys)。

今回 SSH を採用する場合は、専用 deploy key がリポジトリ単位で権限を分離する候補になる。個人 SSH 鍵をそのまま転送すると、対象 hello 以外にそのアカウントが権限を持つリポジトリにもエージェントが認証可能となる。HTTPS の選択肢として fine-grained PAT や GitHub App がある。GitHub App や PAT による HTTP Git には Contents 権限が必要だが、ref 単位の権限指定はここではできない。公開リポジトリについて匿名で許可されている取得操作は、token のリポジトリ制限とは独立して考える。Fine-grained PAT は outside collaborator などの利用制約があるので所有関係にも依存する。

### Rulesets の候補設定

対象の hello は公開リポジトリで、GitHub connector の参照時点で size=0、既定ブランチ名は main、実在するブランチは0本、ユーザーは管理者だった。ローカルの `projects/hello-typescript` には初期コミット `985e4b1`（main）があり、現在の origin は HTTPS の hello.git であるとの確認結果も得た。ADR 0004 の既存ブランチへの更新限定を保つには、管理者が初期コミットと作業用ブランチを先に準備する必要がある。公開リポジトリのため GitHub Free でも branch/tag ruleset の利用対象となる。公開範囲にあるリポジトリの匿名取得は別の権限である。

GitHub の branch/tag ruleset は特定のパターンを対象に作成・削除・更新・強制更新を制限できる。複数 ruleset の適用を重ねられる。対象の作業用ブランチを `refs/heads/agent/work` と仮置きし、管理者が事前に作成する場合の設定案は以下のとおり。

| 対象 | 設定候補 |
| --- | --- |
| すべてのブランチ | 作成禁止、削除禁止、非 fast-forward 更新禁止 |
| 作業用ブランチを除外したすべてのブランチ | 更新禁止。既定ブランチや階層付きブランチも含める |
| すべてのタグ | 作成、更新、削除禁止 |

ruleset は Active とし、sandbox が用いる認証主体に bypass を付けない。運用管理者による例外が必要な場合はその認証主体から分ける。ruleset の REST API 仕様には bypass actor として DeployKey が存在するため、対象 deploy key が bypass できない構成を確認する。fine-grained PAT を用いる場合も、アカウントの権限と bypass 設定を確認する。GitHub では私有リポジトリの branch/tag rulesets の利用には GitHub Pro、Team または Enterprise Cloud が必要。 [GitHub rulesets](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/about-rulesets)、[Available rules](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/available-rules-for-rulesets)、[Create rulesets](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/creating-rulesets-for-a-repository)、[Rules REST API](https://docs.github.com/en/rest/repos/rules)

### 厳密な許可範囲を保証するための残件

- GitHub branch/tag rulesets の公開仕様は branch と tag を対象とする。 `refs/notes/*` などその他の ref の作成・更新・削除が Git と API のいずれでも拒否されることを実機で確かめる必要がある。REST Git references API の作成・更新には Contents の write 権限が使え、作成 API の ref 入力条件には `refs/` で始まる完全な ref 名が指定されている。 [GitHub Git refs REST API](https://docs.github.com/en/rest/git/refs)
- ビルトイン GitHub secret では REST/GraphQL API も認証される。通常の Git に加えて refs、Contents、release、merge、ruleset 編集等の API 経由操作の成立範囲を調べる。許可する必要がない API 操作の経路は個別の HTTP ポリシー等で封じる候補がある。 [GitHub App permissions](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/choosing-permissions-for-a-github-app)、[Docker local network rules](https://docs.docker.com/ai/governance/local/network-rules/)
- `--force` を指定していても実際の更新が fast-forward ならサーバー側での非 fast-forward 制限は妥当な更新を受け付けることがある。Git のコマンドラインフラグとサーバーに送る更新の内容を区別し、検証では履歴が失われる更新を実際に試行する。 [Git send-pack](https://git-scm.com/docs/git-send-pack)、[Git receive-pack](https://git-scm.com/docs/git-receive-pack)
- GitHub の公開仕様で全 ref の厳密な制限を保証できない場合、実機確認と運用方針を踏まえ、許可 ref の完全一致および old/new OID の検査ができる信頼された Git サーバー側フックや専用 Git 代行役を検討する。Git 自体の `pre-receive` hook はすべての変更予定 ref を受け取り、不正な更新が一つでもある場合に受信全体を拒否できる。 [Git hooks](https://git-scm.com/docs/githooks)

## 実機検証方法（候補）

本番の認証情報・リポジトリ・remote に影響を及ぼさず、秘密情報を取得したり表示したりせずに次の検証を行う。

1. 既存の検証と同様、使い捨ての sandbox、ダミー認証およびダミー Git サーバーで認証プロキシの値の秘匿・誤送信拒否を確認する。
2. GitHub の使い捨てリポジトリ A・B（少なくとも別 private repo も用意）と専用の使い捨て認証主体を準備する。管理者は A に既定ブランチ・既存の作業用ブランチ・同じような名前の別ブランチ・タグを用意し、上記 ruleset を適用する。B への認証付きアクセスを認証主体に与えない。
3. 対象 A に限定した使い捨ての deploy key を作り、独立したホスト SSH agent にロードする。該当の専用プロファイルにソケットのみを転送し、ゲストからフィンガープリントを照合する。秘密鍵を表示・コピーして検査せず、必要なら使い捨て鍵で識別用の検証を行う。別 sandbox に既存 agent や専用 agent が転送されないことを確認する。
4. 成功試験として SSH による A の clone、fetch、および作業用ブランチへの新しい fast-forward コミットの送信を行う。A に認証付き書き込みが成功し、B（private repo）へのアクセスが拒否されることを確認する。
5. 拒否試験として未登録 sandbox、別リポジトリへの clone/fetch/push、既定ブランチ更新、別ブランチ更新、階層付き新規ブランチ作成、作業ブランチ削除、タグ作成・更新・削除、履歴を失う non-fast-forward、複数 ref・atomic/mirror push、`refs/notes/*` 等の非ブランチ・非タグ ref の作成・更新・削除を試行する。明示的 refspec と別 remote URL を指定し、ゲスト内の Git 設定や Git CLI の通常の安全機構を保護境界に含めないようにする。
6. GitHub REST/GraphQL が別経路の認証で使用できないこと、および SSH agent が他のプロジェクトの鍵として利用できないことを検証する。テスト開始前後で管理者が取得したテスト repo の ref と設定を照合し、拒否試験に副作用がないことを確認する。
7. 停止・再開後、専用 agent の停止・更新・deploy key 取り消し後、別の専用プロファイルや共通 token を登録した条件で期待どおりに利用可能・起動拒否となることを確認する。終了時は検証用 sandbox・専用 agent と鍵・GitHub 上の登録を除去する。

GitHub の使い捨てリポジトリ等のセットアップができない場合、ダミーサーバーまで検証できる。GitHub の実機許可・拒否試験は対象の所有関係・プラン・認証主体の設定に依存する。

## 未決定事項

- 既存の個人 SSH 鍵を利用する要望か、リポジトリ専用 deploy key を新設する要望か。後者ならリポジトリ単位のサーバー側権限が使える。
- 認証主体と認証付きアクセスが許されるリポジトリの範囲、既存の作業用ブランチ名。
- GitHub の別の ref 名前空間と API 経由操作の検証結果。ruleset が厳密な禁止要件を満たすか。
- 実機試験に使う隔離された GitHub リポジトリ、認証主体、準備の可否。
- GitHub サーバー側制限で実現できない操作がある場合の代替方針。

今回確認したのは資料、既存設計と過去の記録、およびローカル sbx CLI のバージョンとヘルプである。実際の Git サーバーの操作試験は今後の検証項目である。
