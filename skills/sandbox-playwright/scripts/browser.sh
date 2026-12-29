#!/bin/sh
set -eu

cli_version=0.1.27
install_dir=${XDG_DATA_HOME:-$HOME/.local/share}/sandbox-playwright
cli=$install_dir/node_modules/.bin/playwright-cli

if [ "${1:-}" = setup ]; then
  if [ ! -x "$cli" ] || [ "$("$cli" --version)" != "$cli_version" ]; then
    npm install --prefix "$install_dir" --save-exact --no-audit --no-fund "@playwright/cli@$cli_version"
  fi
  exec "$cli" install-browser chromium
fi

export PLAYWRIGHT_MCP_PROXY_SERVER="${PLAYWRIGHT_MCP_PROXY_SERVER:-${HTTPS_PROXY:-${HTTP_PROXY:-}}}"
export PLAYWRIGHT_MCP_PROXY_BYPASS="${PLAYWRIGHT_MCP_PROXY_BYPASS:-${NO_PROXY:-}}"
exec "$cli" "$@"
