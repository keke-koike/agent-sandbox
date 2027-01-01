#!/usr/bin/env bash
set +x
set -euo pipefail

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
env_file="$root/.env"
[[ -f "$env_file" ]] || exit 0

client_id=
client_secret=
while IFS= read -r line || [[ -n "$line" ]]; do
  line=${line%$'\r'}
  case "$line" in
    GOOGLE_SHEETS_CLIENT_ID=*) client_id=${line#*=} ;;
    GOOGLE_SHEETS_CLIENT_SECRET=*) client_secret=${line#*=} ;;
  esac
done < "$env_file"

[[ -n "$client_id" && -n "$client_secret" ]] || exit 0

server=google-sheets
auth_server=google-sheets-auth
sandbox=${SBX_SANDBOX_NAME:-agent-workspace}
node_executable=$(node -p 'process.execPath')

printf '%s\n' "$client_secret" | sbx secret set --force "mcp:$server:client_secret"
sbx mcp add "$server" \
  --url https://sheetsmcp.googleapis.com/mcp/v1 \
  --oauth-authorization-server https://accounts.google.com/.well-known/openid-configuration \
  --client-id "$client_id" \
  --skip-auth \
  --scope https://www.googleapis.com/auth/spreadsheets

sbx mcp add "$auth_server" --command "$node_executable" \
  --args "$root/mcp-tools/google-sheets-auth.ts,$(command -v sbx)"

sandbox_info=$(sbx inspect "$sandbox" --json)
attached=$(printf '%s' "$sandbox_info" | /usr/bin/plutil -extract mcp_servers json -o - - 2>/dev/null) || attached='[]'
for server_name in "$server" "$auth_server"; do
  if [[ "$attached" == *\""$server_name"\"* ]]; then
    sbx mcp unload "$server_name" --sandbox "$sandbox"
  fi
  sbx mcp load "$server_name" --sandbox "$sandbox"
done

sbx exec -i "$sandbox" bash -euc '
  destination="$HOME/.agents/skills/sandbox-google-sheets"
  mkdir -p -- "$destination"
  staging=$(mktemp "$destination/.SKILL.XXXXXXXX")
  trap '\''rm -f -- "$staging"'\'' EXIT
  cat > "$staging"
  mv -f -- "$staging" "$destination/SKILL.md"
' < "$root/skills/sandbox-google-sheets/SKILL.md"
