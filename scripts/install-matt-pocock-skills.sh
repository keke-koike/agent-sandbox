#!/usr/bin/env bash
set -euo pipefail

repository=https://github.com/mattpocock/skills.git
skills_root="$HOME/.agents/skills"
destination="$skills_root/matt-pocock"

mkdir -p -- "$skills_root"
exec 9>"$HOME/.agents/matt-pocock-install.lock"
flock 9

if [[ -d "$destination" ]]; then
  exit 0
fi

printf 'Matt Pocock のスキルをインストールします。\n'
staging=$(mktemp -d "$HOME/.agents/.matt-pocock.XXXXXXXX")
trap 'rm -rf -- "$staging"' EXIT

GIT_TERMINAL_PROMPT=0 git -c credential.helper= clone --quiet --depth=1 --branch main "$repository" "$staging/upstream"
mv -T -- "$staging/upstream/skills" "$destination"
