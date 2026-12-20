# プレビュー公開方式の再評価

調査日: 2026-12-20。対象: PR #2、`sbx v0.57.0`、既存の共通 VM `agent-workspace`。

## 目的と判断

Codex が VM 内で開発サーバーを起動した後に任意のポートを指定し、Mac のブラウザで開ける URL を取得する。公開先は IPv4 ループバックに限定し、VM 停止時に解除する。既存の共有範囲・通信制限・固定ポート公開・会話とキャッシュを考慮する。

- **既存 VM を維持する場合の推奨案:** 管理プロセス内の Streamable HTTP MCP サーバーを sbx MCP gateway に直接登録する。セッションごとに認証された接続だけを受け付け、既存の `PreviewPorts` と停止処理に直接つなぐ。
- **次回の VM 作成時に最も単純な候補:** sbx ネイティブの `ports.publish` capability を持つ Kit。VM 停止時の自動解除も sbx が受け持つ。

## 方式比較

| 方式 | 既存 VM への適用 | 公開・解除の責務 | 技術検証 |
| --- | --- | --- | --- |
| 現在の stdio MCP + 専用 Unix ソケット | 可能 | 管理プロセスが sbx CLI を操作し、独自 IPC を管理 | PR #2 の実機検証済み（HTTP ソケット化のローカル変更前） |
| 管理プロセス内の Streamable HTTP MCP | 可能 | 管理プロセスが直接ツールを実行し、sbx CLI の公開・解除を管理 | 使い捨て VM からの認証付きツール呼び出し成功 |
| ネイティブ guest API + Kit capability | 新規作成が必要 | sbx が動的公開と VM 停止時の解除を管理 | 公式仕様で確認。既存と同じ Kit の API 呼び出しは capability 不足で拒否 |
| 固定ポートの事前公開 | 可能 | 既存 CLI | ポートの事前指定が必要なため動的公開要件を満たさない |

## ネイティブ API

Docker Sandboxes v0.53.0 から、専用の Kit capability を付与することでゲスト側から自動割り当てのループバック公開が可能になった。公開は VM 停止時に消える。固定のホストポート指定には承認が必要。
[Docker v0.53.0 リリース](https://github.com/docker/sbx-releases/releases/tag/v0.53.0)

Kit に追加する設定例（Docker 公式の capability 名・設定値）:

```yaml
capabilities:
  - type: com.docker.sandbox/api@1
    config:
      operation: ports.publish
      approval: none
```

ゲスト内の既存プロキシが提供する `/_sbx/api/ports` に JSON でポート番号を POST すると `host_ip`、`host_port` が返る。停止後の VM 再起動ではこの自動公開は復元されない。
[Docker Kit authoring patterns](https://docs.docker.com/sandboxes/kits/author/patterns/#publish-a-development-service)

### 現環境の検証

- `sbx --version` は v0.57.0。
- 既存 `agent-workspace` の読み取り確認では、固定された `docker.io/sbx/codex@sha256:b9de8fb8388d7d8bbf13b46274d3e1df3819fe0d1037d9b53a4d7a2f5cf83cab` のみを使用し、MCP は static。
- 同じ Codex Kit の使い捨て VM で追加 grant なしの guest POST を実行した。HTTP 403、`{"message":"sandbox API capability not granted"}`。公開一覧は `[]` だった。検証 VM は削除した。
- grant を含むローカル v3 mixin のビルドは、ホストの `docker buildx` が存在しないため失敗した。grant 付与後のポート再利用、固定公開との共存、実際の停止処理は未検証。
- 公式の v3 Kit は組み合わせを VM 作成時に確定する。廃止予定の `sbx kit add` もコンテナの再作成を伴うため、既存 VM を維持しながら追加する公式手段は確認できなかった。
[Kit の再利用と変更](https://docs.docker.com/sandboxes-cli/use-kits/#reuse-a-sandbox) / [sbx kit add](https://docs.docker.com/reference/cli/sbx/kit/add/)

将来移行する場合は既存の会話・キャッシュが実際にどのボリュームにあるか確認する。v3 の保持対象ブロックボリュームは同名・互換設定で再利用できる。テンプレートの保存は VM 全体のバックアップではなく、マウントされたデータは別途扱う必要がある。
[Kit データの保持](https://docs.docker.com/sandboxes-cli/use-kits/#keep-kit-data-when-recreating-a-sandbox) / [テンプレートの制約](https://docs.docker.com/sandboxes-cli/usage/#saving-a-sandbox-as-a-template)

## 既存 VM を維持する案: 直接 HTTP MCP

sbx gateway はホストで動作し、登録した HTTP MCP endpoint に接続できる。`sbx mcp add --url` はループバックホストの endpoint を扱える。`--header` でセッション専用ヘッダー、`--sandbox-identity-headers` で呼び出し元の sandbox ID と名前を付与できる。
[Docker MCP gateway](https://docs.docker.com/sandboxes/architecture/#mcp-gateway) / [sbx mcp add](https://docs.docker.com/reference/cli/sbx/mcp/add/)

```text
現行: Codex → sbx gateway → stdio MCP プロセス → Unix ソケット → 管理プロセス → sbx port publish
代替: Codex → sbx gateway → 管理プロセスの HTTP MCP → sbx port publish
```

### 実測

- 既存 PR と同じ `@modelcontextprotocol/sdk` v1.32.3 の Streamable HTTP transport をホストの一時プロセスで使用。`127.0.0.1` に OS 割当ポートを開き、ランダムなヘッダー値を要求した。
- 同じ固定 Codex Kit の使い捨て VM を static none、ホスト名とループバックへのネットワーク拒否付きで起動した。`sbx mcp add --url http://127.0.0.1:<port>/mcp --header ... --sandbox-identity-headers` と `sbx mcp load` で接続できた。
- VM 内から既存 MCP gateway に対して initialize、tools/list、tools/call を実行した。`preview_probe` の応答は `authenticated-preview-probe`。ホスト側で登録時のセッションヘッダーと、実際の VM ID・名前の一致を確認した。
- 検証用 VM と MCP 登録を削除した。既存共通 VM は読み取りのみ。実アプリのポート公開と終了競合をこの HTTP 構成で一体として検証する作業は未実施（PR #2 の従来構成では検証済み）。

### 実装する場合に必要な点

- localhost の HTTP endpoint はブラウザや他のローカルプロセスからもアクセス可能なので、ランダムなセッション専用ヘッダーを検証し、対象 VM の識別子を gateway のヘッダーと照合する。Host/Origin も限定する。SDK の stateless transport はリクエストごとに新しいインスタンスを作る。[SDK の HTTP transport](https://github.com/modelcontextprotocol/typescript-sdk/blob/main/docs/migration/support-2026-07-28.md)
- MCP 登録時の HTTP プローブを処理できるよう、管理プロセス内で sbx MCP 操作を非同期に実行する。新規要求の受け付け停止、実行中操作の待機、登録解除の後にポートを解除する。
- `sbx port publish` は停止済み VM を起動し、ホスト CLI のマッピング設定は停止後も残す。したがって公開と外部 stop の直列化、セッション所有ポートの解除は引き続き必要。sbx 自体のポート割り当てと同一 spec の再利用を利用する。[sbx port publish](https://docs.docker.com/reference/cli/sbx/port/publish/) / [sbx port ls](https://docs.docker.com/reference/cli/sbx/port/ls/)
- 現行の `preview-mcp.ts` と `preview-bridge.ts` の独自リクエスト・応答経路を直接 HTTP MCP の実装に置き換えられる見込み。実装行数は試作の実装差分を測って判断する。

## 変更範囲

調査時点ではコードと PR を変更せず、現行の未コミット変更を保持した。その後、ユーザーの依頼により直接 HTTP MCP 方式を実装した。実装後の検証結果は [verification.md](verification.md) に記録する。
