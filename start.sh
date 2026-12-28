#!/usr/bin/env bash
set -euo pipefail

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
environment="$root/sbxenv.yaml"
sandbox=agent-workspace

start_paseo() {
  sbx env run --detach "$environment"
  sbx env exec -i "$environment" -- bash -s <<'GUEST'
set -euo pipefail

paseo="$HOME/.local/bin/paseo"
if [[ ! -x "$paseo" ]] || [[ $("$paseo" --version) != 0.22.4 ]]; then
  npm install --global --prefix "$HOME/.local" @getpaseo/cli@0.22.4
fi

"$paseo" daemon config set daemon.listen 0.0.0.0:6767
"$paseo" daemon config set daemon.relay.enabled false
"$paseo" daemon config set features.webUi.enabled true
providers=$("$paseo" daemon config get agents.providers | node -e '
  const { value = {} } = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
  value.codex ??= {};
  value.codex.options ??= {};
  value.codex.options.approval_policy = "never";
  value.codex.options.sandbox_mode = "danger-full-access";
  process.stdout.write(JSON.stringify(value));
')
"$paseo" daemon config set agents.providers "$providers"
GUEST

  sbx env exec "$environment" -- bash -c 'exec "$HOME/.local/bin/paseo" daemon start'
  sbx port publish "$sandbox" 127.0.0.1:6767:6767/tcp4
  printf '\nPaseo: http://127.0.0.1:6767/\n'
}

printf '1) Codex\n2) Paseo on Codex\n> '
read -r choice || exit 0

case "$choice" in
  '') exit 0 ;;
  1) exec sbx env run "$environment" ;;
  2) start_paseo ;;
  *) printf '1 または 2 を入力してください。\n' >&2; exit 1 ;;
esac
