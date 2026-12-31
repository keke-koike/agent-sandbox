#!/usr/bin/env bash
set -euo pipefail

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
environment="$root/sbxenv.yaml"
sandbox=agent-workspace

prepare_sandbox() {
  sbx env run --detach "$environment"
  sbx port publish "$sandbox" 127.0.0.1:3000:3000/tcp4
  sbx env exec -i "$environment" -- bash -s < "$root/scripts/install-matt-pocock-skills.sh"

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

start_paseo() {
  sbx env exec -i "$environment" -- bash -s <<'GUEST'
set -euo pipefail

paseo="$HOME/.local/bin/paseo"
if [[ ! -x "$paseo" ]] || [[ $("$paseo" --version) != 0.22.4 ]]; then
  npm install --global --prefix "$HOME/.local" @getpaseo/cli@0.22.4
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
' "$plugin_id" "$plugin_source")

  case "$plugin_status" in
    missing) "$paseo" plugin add "$plugin_source" ;;
    disabled|running) ;;
    *) "$paseo" plugin reload "$plugin_id" ;;
  esac
}

ensure_registry_plugin anh-chu/genui genui
ensure_registry_plugin roundreddot/better-paseo better-paseo
GUEST

  sbx port publish "$sandbox" 127.0.0.1:6767:6767/tcp4
  printf '\nPaseo: http://127.0.0.1:6767/\n'
}

printf '1) Codex\n2) Paseo on Codex\n> '
read -r choice || exit 0

case "$choice" in
  '') exit 0 ;;
  1) prepare_sandbox; exec sbx env run "$environment" ;;
  2) prepare_sandbox; start_paseo ;;
  *) printf '1 または 2 を入力してください。\n' >&2; exit 1 ;;
esac
