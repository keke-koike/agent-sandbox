#!/usr/bin/env bash
set -euo pipefail

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
environment="$root/sbxenv.yaml"
sandbox=agent-workspace

prepare_sandbox() {
  sbx env run --force --detach "$environment"
  sbx port publish "$sandbox" 127.0.0.1:3000:3000/tcp4

  # skills/ は共有範囲の外にあるため、標準入力で共通 VM に送り、
  # Codex と Paseo が参照する VM 内のスキルディレクトリに配置する。
  sbx env exec -i "$environment" -- bash -euc '
    destination="$HOME/.agents/skills/sandbox-dev-preview"
    mkdir -p -- "$destination"
    # 書き込みが完了してから置き換え、失敗時は一時ファイルを削除する。
    staging=$(mktemp "$destination/.SKILL.XXXXXXXX")
    trap '\''rm -f -- "$staging"'\'' EXIT
    cat > "$staging"
    mv -f -- "$staging" "$destination/SKILL.md"
  ' < "$root/skills/sandbox-dev-preview/SKILL.md"
}

ensure_guest_node() (
  local node_version=v24.13.0 node_arch guest_arch archive release_url staging

  guest_arch=$(sbx env exec "$environment" -- bash -ec '
    export PATH="$HOME/.local/bin:$HOME/.local/share/paseo-node/bin:$PATH"
    if ! command -v node >/dev/null || ! command -v npm >/dev/null; then
      uname -m
    fi
  ') || exit
  case "$guest_arch" in
    '') exit 0 ;;
    aarch64|arm64) node_arch=arm64 ;;
    x86_64) node_arch=x64 ;;
    *) printf 'Node.js の対象外アーキテクチャです: %s\n' "$guest_arch" >&2; exit 1 ;;
  esac

  staging=$(mktemp -d) || exit
  trap 'rm -rf -- "$staging"' EXIT
  cd -- "$staging" || exit

  archive="node-$node_version-linux-$node_arch.tar.gz"
  release_url="https://nodejs.org/dist/$node_version"
  curl -fsSL --retry 3 -O "$release_url/$archive" || exit
  curl -fsSL --retry 3 -O "$release_url/SHASUMS256.txt" || exit
  awk -v archive="$archive" '$2 == archive' SHASUMS256.txt | shasum -a 256 --check || exit

  sbx env exec -i "$environment" -- bash -euc '
    node_parent="$HOME/.local/share"
    mkdir -p -- "$node_parent"
    staging=$(mktemp -d "$node_parent/.paseo-node.XXXXXXXX")
    trap '\''rm -rf -- "$staging"'\'' EXIT
    tar -xzf - --strip-components=1 -C "$staging"
    if ! mv -T -- "$staging" "$node_parent/paseo-node"; then
      [[ -x "$node_parent/paseo-node/bin/node" && -x "$node_parent/paseo-node/bin/npm" ]]
    fi
  ' < "$archive"
)

start_paseo() {
  ensure_guest_node
  sbx env exec -i "$environment" -- bash -s <<'GUEST'
set -euo pipefail

export PATH="$HOME/.local/bin:$HOME/.local/share/paseo-node/bin:$PATH"
paseo="$HOME/.local/bin/paseo"
paseo_version=0.22.4
if [[ ! -x "$paseo" ]] || [[ $("$paseo" --version) != "$paseo_version" ]]; then
  npm install --global --prefix "$HOME/.local" "@getpaseo/cli@$paseo_version"
fi

"$paseo" daemon config set daemon.listen 0.0.0.0:6767
"$paseo" daemon config set daemon.relay.enabled false
"$paseo" daemon config set features.webUi.enabled true
"$paseo" daemon config set pluginsEnabled true
providers=$("$paseo" daemon config get agents.providers | node -e '
  const { value = {} } = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
  value.codex ??= {};
  value.codex.options ??= {};
  value.codex.options.approval_policy = "never";
  value.codex.options.sandbox_mode = "danger-full-access";
  process.stdout.write(JSON.stringify(value));
')
"$paseo" daemon config set agents.providers "$providers"
"$paseo" daemon start

ensure_registry_plugin() {
  local plugin_source=$1 plugin_id=$2 plugin_status

  plugin_status=$("$paseo" plugin ls --json | node -e '
  const [id, source] = process.argv.slice(1);
  const plugins = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
  const plugin = plugins.find((entry) => entry.id === id);
  if (!plugin) {
    process.stdout.write("missing");
  } else if (plugin.installation?.identity?.registry?.id !== source) {
    console.error(`Paseo のプラグイン ID「${id}」は ${source} 以外のプラグインに使われています。`);
    process.exitCode = 1;
  } else {
    process.stdout.write(plugin.enabled ? plugin.status : "disabled");
  }
' "$plugin_id" "$plugin_source") || return

  case "$plugin_status" in
    missing) "$paseo" plugin add "$plugin_source" ;;
    disabled|running) ;;
    *) "$paseo" plugin reload "$plugin_id" ;;
  esac
}

if ! ensure_registry_plugin anh-chu/genui genui; then
  printf 'Paseo プラグイン genui のセットアップに失敗しました。\n' >&2
fi
if ! ensure_registry_plugin roundreddot/better-paseo better-paseo; then
  printf 'Paseo プラグイン better-paseo のセットアップに失敗しました。\n' >&2
fi
GUEST

  sbx port publish "$sandbox" 127.0.0.1:6767:6767/tcp4
  printf '\nPaseo: http://127.0.0.1:6767/\n'
}

printf '1) Codex\n2) Paseo on Codex\n> '
read -r choice || exit 0

case "$choice" in
  '') exit 0 ;;
  1) prepare_sandbox; exec sbx env run --force "$environment" ;;
  2) prepare_sandbox; start_paseo ;;
  *) printf '1 または 2 を入力してください。\n' >&2; exit 1 ;;
esac
