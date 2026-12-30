#!/usr/bin/env bash
set -euo pipefail

repository=https://github.com/mattpocock/skills.git
cache="$HOME/.local/share/agent-sandbox/matt-pocock"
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

use_installed_snapshot() {
  if [[ -n "$current_snapshot" && -d "$current_snapshot" ]]; then
    printf '最新版を取得できなかったため、導入済みの Matt Pocock スキルを使用します。\n' >&2
    exit 0
  fi
  printf 'Matt Pocock のスキルを取得できませんでした。\n' >&2
  exit 1
}

remote_head=$(GIT_TERMINAL_PROMPT=0 git -c credential.helper= ls-remote --exit-code "$repository" refs/heads/main) ||
  use_installed_snapshot
revision=${remote_head%%$'\t'*}
snapshot="$cache/$revision"

if [[ ! -d "$snapshot" ]]; then
  printf 'Matt Pocock のスキルをインストールします (%s)。\n' "${revision:0:7}"
  staging=$(mktemp -d "$cache/.install.XXXXXXXX")
  trap 'rm -rf -- "$staging"' EXIT

  git -C "$staging" init --quiet
  GIT_TERMINAL_PROMPT=0 git -C "$staging" -c credential.helper= fetch --quiet --depth=1 "$repository" "$revision" ||
    use_installed_snapshot
  git -C "$staging" archive "$revision" skills | tar -xf - -C "$staging"
  mv -T -- "$staging/skills" "$snapshot"
fi

if [[ "$current_snapshot" != "$snapshot" ]]; then
  ln -sfnT -- "$snapshot" "$link"
fi
