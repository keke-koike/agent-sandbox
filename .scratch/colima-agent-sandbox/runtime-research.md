# エージェント隔離環境の実行基盤比較

調査日: 2026-12-19

選定結果: 比較調査を踏まえ、ユーザーは既存の隔離環境管理機能を活用できる `sbx` を採用し、権限と認証分離を別途検討する方針を選択した。[新しい計画](../sbx-agent-sandbox/spec.md) を参照。以下の比較・推奨は選定前の調査記録である。

対象は Apple Silicon Mac 上で動く Codex CLI の YOLO 運用。[確定仕様](spec.md)、[用語集](../../GLOSSARY.md)、[ADR 0001](../../docs/adr/0001-project-specific-colima-profiles.md)、[ADR 0002](../../docs/adr/0002-delegate-authenticated-git-operations.md) を前提とする。本資料は実行基盤の再評価であり、仕様・設計判断の変更、導入、ログイン、VM の作成、通信・Git 操作の実機検証は行っていない。

## 結論

- **確定仕様をそのまま満たすことを優先するなら、Colima 案の検証を継続するのが妥当。** 専用プロファイル・Docker コンテナの権限分離・Git 代行役を同じ VM 内に置けるため、現在の設計判断を維持できる。ただし送信制御と Git 代行役の成立性は未検証。
- **Docker Sandboxes の standalone `sbx` は有力な簡略化候補。** Docker Desktop や有料契約は local compute に必要なく、名前付き microVM、ネットワークポリシー、localhost 転送、Codex の ChatGPT OAuth、永続化などを既製機能として持つ。一方、既定のエージェントには sudo と VM 内 Docker の操作権限があり、Git の push 先 ref を認証プロキシだけで制限する機能は確認できなかった。現在の `sbx` のホスト OAuth は global only であり、認証状態のプロジェクト別保存にも差がある。これらは採用前に解決が必要。
- **Lima を直接使う案は追加候補。** 今回は Docker を操作させない要件のため、VM 内に Docker を入れず、信頼する管理用アカウントと非特権のエージェント用アカウント、Git 代行役を分ける構成が考えられる。Docker CLI/Compose とネットワーク保持用コンテナを省ける可能性があり、Lima 2.3 のホスト loopback 拒否機能も利用できる。代わりに Linux ユーザー・権限・接続制御の安全な設定と再起動の検証が必要。

Docker Sandboxes を候補から除外する理由を Docker Desktop の料金だけに求める必要はない。現時点での比較軸はネットワーク境界、Git の操作境界、権限、認証状態の分離、実装工数である。

## 調査対象機の現状

読み取りによる確認結果は macOS 27.0.1 arm64、空き容量約 57 GiB、`sbx` v0.57.0、Colima 0.10.3、Lima 2.3.1 がインストール済み。Codex CLI も検出済み。Docker CLI、Podman、Apple `container` は PATH 上で未検出。`sbx --version` とヘルプでバージョン・オプションを確認した段階であり、各製品の動作・設定済みアカウント・既存 VM の稼働状況は未確認。`sbx` v0.57.0 は 2026-12-16 の公式リリースに対応する。[Docker Sandboxes release notes](https://docs.docker.com/sandboxes-cli/release-notes/)

## 要件別の比較

以下の評価は公式仕様から構成できる見込みを表す。「要実装」は製品が境界を自動で作らないこと、「差異あり」は現状の標準機能が仕様上の要求と一致しないことを指す。いずれも実機合格を意味しない。

| 確定要件 | Colima + Docker（現計画） | Docker Sandboxes（local sbx） | Lima 直接 |
| --- | --- | --- | --- |
| 許可プロジェクト1つの共有・既存パス維持 | 明示 VM mount + bind mount | 明示 direct mount、symlink/hardlink の確認は必要 | 明示 VM mount |
| 専用プロファイル・同時起動1つ・無関係な環境に作用しない | profile を明示、ラッパーで管理 | 名前付き microVM、ラッパーで管理 | 名前付き instance、ラッパーで管理 |
| 非 root・管理権限なし・Docker 操作経路なし | コンテナで実現する案 | 差異あり。標準 agent は sudo、専用 Docker を操作可 | 管理アカウントと非特権の agent を分割、エンジンを省く案 |
| SSH agent / ホスト MCP / skills / 既存設定を渡さない | 明示的に非共有 | SSH agent と skills は既定有効。無効設定が必要、MCP は非接続 | 明示的に非共有、SSH forwarding を無効化 |
| 通常の外向きインターネット・宛先 allowlist なし | ネットワーク名前空間で制御する案 | 専用 sandbox の包括 allow + deny CIDR/host が候補。global policy、proxy、例外等は要検証 | root 管理の firewall で deny ranges 等を実装 |
| ホスト・LAN・他 VM のサービスへの直接接続禁止 | フィルタと経路検証が必要 | host-side proxy で制御、他 sandbox 直接通信禁止。LAN/他製品 VM への到達経路は要検証 | hostLoopback false + 実アドレス等の firewall が必要 |
| 指定ポートだけ Mac の localhost に公開 | VM/コンテナの両段で bind と自動転送を確認 | publish 既製機能、再開時の残存 mapping 確認 | 明示静的転送、全自動転送を抑止 |
| Node.js・Python・TypeScript・Git、公開依存・build/test | 既定イメージと追加ツール設定 | kit/template で調整、バージョン固定要確認 | 公式 guest image + provision で調整 |
| ChatGPT 認証・会話・キャッシュのプロジェクト別永続化 | 専用 volume、device code | 会話・キャッシュは専用 VM。標準 OAuth は host global only のため差異あり | 専用 VM の guest ディスク、device code |
| Git の認証情報を秘匿 | Git 代行役に保持、要実装 | proxy による秘匿は既製機能。ただし操作の範囲が広い | 別 Unix ユーザーの Git 代行役、要実装 |
| 指定 repo の fetch、指定 branch の通常 push のみ | Git 代行役、要実装 | proxy path/method/query だけでは ref 制御不可。外部の代行役等が必要 | Git 代行役、要実装 |
| 停止・再開・明示 reset・キャッシュ単独削除 | profile と volume を管理 | ライフサイクル既製。cache と認証 reset の独立性を補う | 名前付き instance、個別 guest 領域を管理 |

## Docker Sandboxes の詳細

### 製品・費用・前提

`sbx` は Docker Desktop やホスト Docker Engine なしで動作する独立 CLI。Apple silicon / macOS 14 以降をサポートする。Docker アカウントへのログインが必要。local CLI とローカル計算資源は商用利用を含め無料とされ、Docker 管理の cloud compute と Docker AI Models は別課金。組織による強制的な network/filesystem/MCP policy 等の統制は別途有料。個人利用時にもローカルのネットワークポリシーと個別 sandbox の設定は可能だが、所属アカウントに組織の制約がある場合はそれを上書きできない。[Install](https://docs.docker.com/get-docker/sandboxes/)、[CLI](https://docs.docker.com/sandboxes-cli/)、[FAQ](https://docs.docker.com/sandboxes/faq/)、[Local policy](https://docs.docker.com/ai/governance/local/)

### 共有と権限

名前付き microVM ごとに Linux カーネル、保存状態を持つ。direct mount で明示的なプロジェクトを read-write 共有する。`--clone` はホスト側を read-only として別 clone を変更するため、既存作業ツリーへの即時反映を求める現在の利用方針には direct mount が近い。`sbx run` はパス省略時にカレントを共有するためパスの明示が必要。共有範囲外 symlink は追跡しないと説明されるが、hardlink は共有パスからアクセス可能と明記される。ハードリンク・worktree の起動前検査はどの基盤でも残す。[Isolation layers](https://docs.docker.com/sandboxes/security/isolation/)

標準 agent は非 root ユーザーだが sudo が可能で、同じ microVM 内の専用 Docker Engine を操作できる。ホスト Docker daemon には到達しない。現在の「エージェントの管理権限・Docker socket を渡さない」仕様とは差があり、単に agent に Docker を使うよう頼まなければよいという範囲外指定とは区別が必要。カスタム kit/template による権限変更の可能性はあるが、sudo・Docker socket・daemon 管理、権限昇格を外部から強制的に無効化する製品オプションは今回の資料・ヘルプから確認できなかった。Docker CLI の削除だけでは sudo で再導入可能なため境界にならない。[Default security posture](https://docs.docker.com/sandboxes/security/defaults/)、[Codex agent](https://docs.docker.com/sandboxes-cli/agents/codex/)

### 外向き通信と転送

全 outbound TCP がホスト側 proxy を通り、guest 内から直接別 sandbox へ接続できない構成。Open preset を使うと任意の TCP 宛先を許可し、CIDR/ホスト名による deny を追加できる。deny は allow に優先し、直接接続時は DNS 解決した IP も CIDR ルールと照合される。`--deny-network` を作成と同時に指定できることは installed v0.57.0 の help でも確認した。UDP は既定無効（実験的な有効化が可能）、ICMP は不可。通常の HTTPS、SSH 等が必要な範囲には適合可能だが、全プロトコルのインターネット通信を意味する場合は要確認。[Outbound network access](https://docs.docker.com/sandboxes/network-access/)、[Policy deny network](https://docs.docker.com/reference/cli/sbx/policy/deny/network/)、[Isolation layers](https://docs.docker.com/sandboxes/security/isolation/)

ただし Open と private CIDR deny だけで要求の全経路が閉じると判断してはいけない。

- `host.docker.internal` 経由で proxy がホスト localhost に接続できる。ホスト名・localhost・IPv4/IPv6 loopback、実際のホスト・LAN・VM のアドレス、VPN の追加範囲を deny する設計と検証が必要。固定の RFC1918 範囲だけでは IPv6、link-local、CGNAT や VPN、グローバルアドレスを持つローカルサービスを取りこぼす可能性がある。
- upstream proxy が hostname を自ら解決する場合、CIDR による解決先 IP の照合は働かないと明記されている。`sbx` は既定で OS の proxy / PAC 設定を継承する。無条件継承を避けられる設定、ネットワーク変更時の再評価は必須。hostname deny にも共有 IP 等の制約がある。
- Open preset は local global の設定と判明した。既存環境を変更しない要件のため、既存の preset を勝手に初期化・リセットしない。installed v0.57.0 の `sbx policy allow network --help` では、wildcard `**` による全ホスト許可と `--sandbox` による個別適用が利用可能。作成時 deny との併用を実証する。組織管理中の場合は組織の allow が優先され、個人ルールで拡大できない。

[Host services](https://docs.docker.com/sandboxes-cli/workflows/development/)、[Manage local network rules](https://docs.docker.com/ai/governance/local/network-rules/)、[Upstream proxy](https://docs.docker.com/ai/sandboxes/configuration/upstream-proxy/)、[Policy deny network](https://docs.docker.com/reference/cli/sbx/policy/deny/network/)

指定ポートは作成時 `--publish` でホスト loopback に公開可能。`sbx port publish --help` で既定 loopback（127.0.0.1 / ::1）、`sbx run --help` で bind IP の明示が可能なことを確認した。既存 sandbox への再接続時に `--publish` を追加しても反映されず、既存の mapping は停止・再開で保持されると公式説明にある。起動時の指定との一致を検査する。[Develop and test locally](https://docs.docker.com/sandboxes-cli/workflows/development/)、[Usage](https://docs.docker.com/sandboxes-cli/usage/)

### SSH agent、MCP、skills

SSH agent 転送は既定有効。`ssh.agentForwardingEnabled` を無効化できるが global 設定のため、既存利用に影響しない設定方法を確認する。skills は `--skills off` で作成時から共有しない。既存 VM には後から変更できず再作成が必要。host MCP は接続しない。installed `sbx run --help` では `--static-mcp none` を確認済み。追加 MCP・kit・environment file が host コマンドを実行する設定やプロジェクト内の書き換え可能な設定を取り込まないことも必要。[Git workflows](https://docs.docker.com/sandboxes-cli/workflows/git/)、[Agent skills](https://docs.docker.com/sandboxes-cli/workflows/agent-skills/)、[MCP tools](https://docs.docker.com/sandboxes-cli/mcp-gateway/)、[Sandbox environment files](https://docs.docker.com/ai/sandboxes/configuration/environment-files/)

### Codex と永続状態

公式の built-in Codex は標準で `--dangerously-bypass-approvals-and-sandbox` を使い、ホストの `~/.codex` 設定を取り込まない。ChatGPT subscription はホストから `sbx secret set openai --oauth` のフローで利用できる。認証トークンは macOS Keychain に保存する説明がある。ただし installed v0.57.0 の `sbx secret set --help` は OAuth が OpenAI/global only と記載している。サービス秘密値全般が per-sandbox scope を持つことと OAuth が同様に分離できることは別で、現在のプロジェクト別認証・reset 要件はこの標準方式のままでは満たせない。別案として実際の guest 内 Codex CLI 標準 device code 認証を用いるカスタム構成、あるいは認証情報の global 管理への仕様変更がある。前者は built-in proxy の干渉なしに動くか要検証、後者は承認が必要。[Codex agent](https://docs.docker.com/sandboxes-cli/agents/codex/)、[Credentials](https://docs.docker.com/sandboxes-cli/configuration/credentials/)、[OpenAI authentication](https://learn.chatgpt.com/docs/auth)

ローカル sandbox は通常最後のセッション終了後に停止し、有効期限がない。`sbx stop` は状態を保持、`sbx run --name` で再接続、`sbx rm` は VM の保存内容を削除するが直接共有したホストコードは残る。通常時の STOP/START でパッケージと会話が残る見込み。セッション mixin は削除・再作成後も会話を保持する目的のため、明示 reset で会話も削除する要求との整合を確認する。`--detach` は永続的な起動状態へ変更するためこの用途では不要。cache の単独削除と他 sandbox に影響しない管理ラッパーは必要。[Lifecycle](https://docs.docker.com/sandboxes/lifecycle/)、[Usage](https://docs.docker.com/sandboxes-cli/usage/)、[Codex agent](https://docs.docker.com/sandboxes-cli/agents/codex/)

### Git の操作制約は残る

built-in GitHub 認証はホスト proxy が GitHub の複数ドメインに秘密値を付ける方式で、GitHub CLI を含む API 操作にも使える。秘密値の取り扱いは改善できるが、指定ブランチのみを通常 push する操作境界は備わらない。ホストの `gh auth token` を使う例も今回の専用・最小権限トークン要件に適さない。[Authenticate tools](https://docs.docker.com/sandboxes-cli/workflows/authentication/)、[Credentials](https://docs.docker.com/sandboxes-cli/configuration/credentials/)

`sbx policy` の HTTP 制約は method/path/query が中心。Git の smart HTTP push では `POST .../git-receive-pack` の本文に更新対象 ref、旧・新 OID が含まれ、同一 URL で作成・削除・更新を実行できる。したがってリポジトリの URL にルールを付けても、対象 branch、強制による非 fast-forward 更新、削除、複数 ref の区別はできない。付加的な API 経路もあるため、GitHub ドメインに書き込み用トークンを注入するだけでは仕様を確実に満たせない。[HTTP rules](https://docs.docker.com/reference/cli/sbx/policy/allow/network/)、[Git HTTP protocol](https://git-scm.com/docs/gitprotocol-http/2.52.0.html)、[Git pack protocol](https://git-scm.com/docs/gitprotocol-pack)

Git サーバー側で全 branch/tag に対する作成・更新・削除制限、非 fast-forward 拒否、専用 identity を組み合わせる案はある。GitHub の branch/tag ruleset は公開 repo の Free、非公開 repo の Pro/Team/Enterprise Cloud で利用でき、設定には権限が必要。実リポジトリも Git サービスも今回固定されておらず、既存ポリシーへの変更や有料契約を一般的な前提にできない。専用 identity が別 repo 等の操作を行えないことも別途必要。[GitHub rulesets](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/available-rules-for-rulesets)

既存 ADR の Git 代行役を利用するなら、`sbx` の guest root から参照できる領域にトークンを置くことはできない。ホストの信頼する専用プロセスや別隔離領域で固定 remote/ref を検査し、自分の bare repo で操作する設計が要る。通信制限を維持して受け渡すための安全な経路（ホストが起点のデータ交換等）の検証も必要。任意 host API への接続や shared `.git/config`・hooks 実行による実装は ADR に反する。

## Colima の詳細

Colima はプロファイルごとに VM、runtime、コンテナ・volume を分けられる。Docker runtime にはホスト Docker CLI の導入が必要だが Docker Desktop は不要。Colima は MIT ライセンス、Docker Engine はオープンソースで、これらのローカル構成そのものについて製品アカウント・有料契約を必要とする条件は確認していない。Codex の ChatGPT アカウントと必要に応じて Git 側のアカウントは別途必要。[Colima profiles](https://colima.run/docs/profiles/)、[Installation](https://colima.run/docs/installation/#docker-cli)、[Colima license](https://github.com/abiosoft/colima/blob/v0.10.3/LICENSE)、[Docker Engine](https://docs.docker.com/engine/)

現計画では、VM 側で絶対パスの1プロジェクトのみ mount し、さらに agent コンテナへの bind mount、非 root、capability 除去、no-new-privileges、socket 非共有を設定する。root/CAP_NET_ADMIN を持たない agent が変更できないネットワーク保持用コンテナ側の名前空間を使い、Git 代行役は別コンテナにする。この設計は標準 Docker 機能の組み合わせであり、Colima の既定設定で付与される境界ではない。Colima のホーム共有、Docker context 自動有効化、Lima の自動 port forwarding を明示的に制御する必要がある。[Colima configuration](https://colima.run/docs/configuration/)、[Colima v0.10.3 の VM 構成](https://github.com/abiosoft/colima/blob/v0.10.3/environment/vm/lima/yaml.go)、[Docker container networks](https://docs.docker.com/engine/network/#container-networks)、[Docker port publishing](https://docs.docker.com/engine/network/port-publishing/)

Colima が利用する Lima の user-v2 は VM 間通信をサポートする。Lima の標準 user-mode network の合成ホスト入口とも挙動が異なる。設計では名前空間側のフィルタを境界とし、Colima と Lima の経路が実際にどの名前/IP を使うかを試験する。Docker の loopback publish が VM で成立しても、Mac 側の Lima port forwarding により未指定 port や非 loopback に公開される可能性を検査する。[Lima user-v2](https://lima-vm.io/docs/config/network/user-v2/)、[Lima port forwarding](https://lima-vm.io/docs/config/port/)

現計画の Git 代行役は bare repository、Git bundle、固定 remote/ref、fast-forward 検査を使う。`sbx` の組み込み Git 認証でもこの要件が解決しないため、立ち上げ工数の比較に Git 代行役の工数を両者とも含める。Git の標準 bundle/receive-pack は必要なデータ交換と ref 更新を行えるが、任意パス、任意引数、hooks を信頼しない実装が別途必要。[Git bundle](https://git-scm.com/docs/git-bundle)、[Git push](https://git-scm.com/docs/git-push)、[Git receive-pack](https://git-scm.com/docs/git-receive-pack)

## 他の実行基盤

### Lima 直接

Lima は CNCF のプロジェクトで、macOS で Linux VM、ファイル共有、転送、名前付き instance を管理する。オープンソースソフトウェアのローカル稼働に別製品アカウントは不要。公式の AI agent 利用例もプロジェクトの個別共有を案内している。今回の installed 2.3.1 では Docker CLI/Compose を追加せずに検証できる。[Lima](https://lima-vm.io/docs/)、[AI agents](https://lima-vm.io/docs/examples/ai/)、[Installation](https://lima-vm.io/docs/installation/)、[License](https://github.com/lima-vm/lima/blob/master/LICENSE)

直接案は VZ guest、明示した project mount のみ、`containerd.system`/`containerd.user` を無効化、SSH agent forwarding を無効化し、信頼する管理用ユーザーから別の非特権アカウントを起動する。Lima の通常の guest ユーザーには sudo が与えられる構成があるので、そのまま Codex を実行することはしない。agent の実効 UID、補助グループ、sudo/setuid/capability、管理ユーザーの home やプロセスに到達しないことを検証する。VM 内 root 管理の firewall は agent と全 child process の通信に適用する。Git 代行役は別 Unix UID の保護領域に置き、固定操作だけ許す socket で接続する構成案。この境界をコンテナなしで十分分離できるか実証が必要で、権限設定の確認が増える。[Lima usage](https://lima-vm.io/docs/usage/)、[Cloud-init user-data](https://github.com/lima-vm/lima/blob/master/pkg/cidata/cidata.TEMPLATE.d/user-data)、[Plain mode](https://lima-vm.io/docs/config/plain/)

Lima v2.3 では VZ + 標準 user-mode network の `networkOpts.hostLoopback: false` が利用可能となり、guest から `host.lima.internal` (`192.168.5.2`) を利用した Mac loopback への接続を禁止できる。DNS と外部接続を維持する仕様になっているが、Mac の LAN アドレス上のサービスには届き得る。このため別の送信フィルタが必要。user-v2 では当該設定を使えない。plain mode は containerd、agent forwarding、動的 port forwarding 等と同時にファイル共有も無効にするのでこの用途の既定構成には向かず、個別設定で制御する。[Default user-mode network](https://lima-vm.io/docs/config/network/user/)、[Plain mode](https://lima-vm.io/docs/config/plain/)、[Lima port forwarding](https://lima-vm.io/docs/config/port/)

プロジェクトごとに VM ディスクに保存するため Codex 認証、会話、cache を分離できる。Docker イメージのレシピを省ける場合もあるが、開発ツールの provision と再現性、Git 代行役の分離・リソース制限・エージェントの権限検証が必要。この案を採用するなら ADR 0001 の実行基盤と guest 内の構成を見直し、ADR 0002 の責務・秘密の分離は維持する。

### Podman machine

macOS では Linux VM が必要で `podman machine` が管理する。rootless container の利用、名前付き machine、明示 volume（既定は home 共有のため変更が必要）、container network/namespace、port binding を提供する。macOS provider は gvproxy のユーザーモード通信を使うため、名前空間・rootless だけでは host/LAN への宛先制約にならない。専用 VM・権限制御・ネットワーク保持と送信フィルタ・別 Git 代行役を作る点は Colima 案と類似。認証、会話、cache、停止再開も自作ラッパーで整える必要がある。[Podman machine init](https://docs.podman.io/en/stable/markdown/podman-machine-init.1.html)、[Podman run](https://docs.podman.io/en/latest/markdown/podman-run.1.html)、[License](https://github.com/containers/podman/blob/main/LICENSE)

オープンソースでローカル利用に製品アカウントや有料計算契約の条件は確認していない。今回の Mac への導入が追加となり、現 Colima 案より Git やネットワーク分離の実装が大幅に減る根拠がないため優先度は低い。

### Apple `container`

Apple silicon / macOS 26 以降を主対象とし、OCI image から Linux コンテナを軽量 VM として起動する Apple の OSS。今回の OS/CPU は動作前提に合う。管理サービスはローカルで、製品アカウントや有料契約は基本機能に記載されていない。プロジェクト mount と volume、起動停止、OCI tool image を用いた構成が考えられる。[Apple container README](https://github.com/apple/container/blob/main/README.md)、[Command reference](https://github.com/apple/container/blob/main/docs/command-reference.md)

ネットワークは標準で同じ vmnet network に属する guest 同士と Mac から IP で到達可能。分離ネットワークを作る API はあるが、通常の NAT ネットワークの外部接続と Mac/LAN 宛先への遮断を細かく区別する既製ポリシーは今回の資料から確立できなかった。host-only network はインターネットを維持する条件と合わない。ポートを localhost に publish しても、別の直接 IP 到達経路が閉じたことにはならない。専用ネットワークと firewall、Git 代行役、Codex 認証・永続状態を自分で設計する工数があり、今回新規導入するまでの利点が明確でない。[Networking](https://github.com/apple/container/blob/main/docs/networking.md)、[Network modes (source)](https://github.com/apple/container/blob/main/Sources/ContainerResource/Network/NetworkMode.swift)

### macOS プロセス単位の sandbox

Codex CLI 組み込み sandbox や Anthropic Sandbox Runtime (`srt`) は OS レベルでファイル・ネットワーク制限を提供できる。`srt` は任意プロセス用で macOS Seatbelt と host proxy を利用する研究プレビュー、ファイル読み取りの既定が広く、ネットワーク設定は実装に依存する。今回の独立 VM、プロジェクトごとの専用環境、YOLO 境界、永続ディスク、ユーザーに見えない Git 操作権限の分離を製品だけで満たすものではない。新たに VM 同等の運用を構築するより、VM を選ぶ方が要件との整合性が高い。[Anthropic Sandbox Runtime](https://github.com/anthropics/sandbox-runtime)、[OpenAI persistent agents security](https://developers.openai.com/blog/securing-persistent-agents-like-openclaw-at-openai)

## 必須要件と実装方式の判断

| 判断対象 | 扱い |
| --- | --- |
| 共有範囲の限定、ホスト認証・SSH agent・MCP・skills 非共有 | 必須境界。起動時に実証 |
| 公開インターネットと host/LAN/他 VM の直接接続拒否、指定 localhost port | 必須境界。製品名や NAT の説明だけで合格にしない |
| Git 代行役の認証情報秘匿、固定 repo + branch および ref 更新条件 | 必須境界。GitHub 専用 token の repo スコープだけでは不足 |
| 管理権限・capability・Docker socket を渡さない | 確定仕様の制約。VM 内 Docker を許容するなら利用方針との整合を確認し仕様変更が必要 |
| Codex ChatGPT 認証とプロジェクト別の保存状態 | 必須。認証をホストに global 保存する案、同一 OAuth の共有範囲変更は再確認が必要 |
| Colima 固有の profile、Docker/Compose、ネットワーク保持用 container、Debian image | 具体的な実装方式・既存 ADR。代替案のメリットを検証して変更可能 |
| Git 代行役のコンテナ、Unix socket、bundle 交換 | ADR の責務を満たすための具体案。安全な別方式があれば見直し可能 |

## 最短の成立性検証と選定手順

現状の機能を一式作り始める前に、以下の順で既存の受入条件に影響する箇所を小さく検証することを提案する。今回の調査では実行していない。

1. **`sbx` を採用候補として残せるかの調査・最小検証**。まず現行にある sudo/Docker なしの強制設定、ChatGPT 認証の per-project scope、別 Git 代行役との安全なデータ交換について、利用する v0.57.0 で実証可能な方法があるか確認する。ここで必須境界を満たせない場合は `sbx` による完全な実装を進めず、Colima または Lima 直接へ。`sbx policy allow network --help` では `**` を対象 sandbox に限定できると確認済み。既存 global preset/SSH 設定を変更せずに per-sandbox の包括 allow + 作成時 deny を組み合わせ、ダミーの private CIDR・ホスト名・IPv6・名前解決後のIP・proxy 経由が全て拒否されるかを見る。ホスト側 proxy が使われる場合の挙動を確認してから採否を決める。
2. **Lima 直接案の小さな比較実験**。利用可能な 2.3.1 で VZ + default user-mode network + `hostLoopback:false`、使い捨てプロジェクトの一箇所 mount、非特権ユーザー、明示転送だけを設定できるか確かめる。管理者・Git 代行役と agent の権限分離、任意プロセス・ユーザー切替・SSH agent / Docker / sudo / 管理ファイルに対する検査、ネットワーク制限の起動順と復旧が成立するなら Docker 未導入の現状を活かせる。Linux の権限制限の自作が既存 Colima 案より増える場合は Colima へ進む。
3. **Colima 案の検証**。既存計画を使い、Docker CLI/Compose が必要なら導入の前提を確認する。VM と agent コンテナ双方で共有を1つに限定し、専用プロファイル、非特権起動、別 Git 代行役の境界を示す。ネットワーク保持用コンテナのルールの適用前・失敗時に Codex が起動しないこと、再作成時にもルールが先であることを確認する。
4. **有力候補共通のネットワーク試験**。空の専用 VM と検証ファイル・制御された HTTP/TCP サービスを用意し、ホスト loopback・ホストの LAN IP・別 LAN アドレス・別 VM アドレス・IPv6・名前/IP 直接指定・DNS・upstream proxy・VPN を検査する。対象ポートへ到達できる対照経路を先に確かめる。公開の任意 TCP/HTTPS、Codex、npm/PyPI と、Mac localhost への指定 HTTP/WebSocket 転送が成功することを同時に確認。LAN と未指定 port は失敗させる。
5. **Git の試験**。最小権限のダミー認証と検証用 repo を使用し、固定リポジトリの fetch と指定ブランチの新規作成/fast-forward push のみを実証。別 repo/ref、main、tag、削除、複数 ref、非 fast-forward、改変した config/hooks、任意コマンド、malformed bundle、トークンの漏洩（ファイル、環境、ログ、返答）を検査する。強制更新が同じ push の本文から行えることを考慮し、HTTP method/path のみの試験に限定しない。
6. **認証・会話・保存と切替の通し確認**。ChatGPT subscription を CLI 標準認証で利用し、VM 停止/再開、コンテナ再作成、2つのダミープロジェクトの切替、cache 単独削除、状態リセット、ポート変更、異常終了からの復旧を試す。実プロジェクト、ホストの既存認証、実 repo への書き込みは必須にしない。

まず `sbx` の標準機能にない Git・権限制御・認証分離を解決できるかで採否を絞れば、不要な全面実装を避けられる。厳密な境界を維持した `sbx` 構成が成立しない限り、今ある Colima 構成を基準とし、直接 Lima が実装・検証・保守の総工数を下げることを明確に示せた場合に基盤変更を提案する。

## 未確認事項

- 設定、ライセンス、アカウント範囲等は調査時点の公式資料・installed CLI ヘルプでの確認。いずれの基盤も実際の mount、権限境界、ネットワーク、Git 転送、OAuth、停止・永続化の合格を確認していない。
- `sbx` の既存 global/organization policy、SSH agent forwarding の実際の状態、個別 sandbox 設定との適用順、proxy 設定、OAuth 同時利用の実際の挙動は未確認。
- `sbx` カスタム kit/template で管理権限や VM 内 Docker の利用を確実に除去する方法、per-project ChatGPT 認証、既定 Git credential proxy の安全な代替を確認できていない。
- 現 Colima 案の Docker/Lima 連携、非 root のエージェントへのフィルタ適用、Git 代行役の防御、port forwarding の挙動も未検証。直接 Lima 案は権限管理とファイル共有の動作確認が必要。
