#!/usr/bin/env bash
set -euo pipefail

repository=https://github.com/mattpocock/skills.git
revision=558baad362af1352fb24c7998d758ba15ed8d581
cache="$HOME/.local/share/agent-sandbox/matt-pocock"
snapshot="$cache/$revision"
skills_root="$HOME/.agents/skills"
link="$skills_root/matt-pocock"

mkdir -p -- "$cache" "$skills_root"
exec 9>"$cache/install.lock"
flock 9

current_snapshot=
if [[ -L "$link" ]]; then
  current_snapshot=$(readlink -- "$link")
  case "$current_snapshot" in
    "$cache"/*) ;;
    *) printf '別のインストールが %s を使用しています。\n' "$link" >&2; exit 1 ;;
  esac
elif [[ -e "$link" ]]; then
  printf '別のインストールが %s を使用しています。\n' "$link" >&2
  exit 1
fi

if [[ ! -d "$snapshot" ]]; then
  printf 'Matt Pocock のスキルをインストールします (%s)。\n' "${revision:0:7}"
  staging=$(mktemp -d "$cache/.install.XXXXXXXX")
  trap 'rm -rf -- "$staging"' EXIT

  git -C "$staging" init --quiet
  GIT_TERMINAL_PROMPT=0 git -C "$staging" -c credential.helper= fetch --quiet --depth=1 "$repository" "$revision"
  git -C "$staging" archive "$revision" skills | tar -xf - -C "$staging"
  mv -T -- "$staging/skills" "$snapshot"
fi

if [[ "$current_snapshot" != "$snapshot" ]]; then
  ln -sfnT -- "$snapshot" "$link"
fi
