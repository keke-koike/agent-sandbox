#!/bin/sh
# Mac 本体で誤って実行した場合に、ホストの開発環境を書き換えないようにする。
set -eu
test "${IS_SANDBOX:-}" = true || test "${IS_SANDBOX:-}" = 1 || {
    echo 'This script must run inside Docker Sandboxes.' >&2
    exit 1
}

if ! command -v python3 >/dev/null || ! command -v git >/dev/null ||
   ! command -v xz >/dev/null ||
   ! python3 -c 'import venv, ensurepip' >/dev/null 2>&1; then
    sudo -n apt-get update
    sudo -n apt-get install -y --no-install-recommends python3 python3-venv git xz-utils
fi

node_version=v24.24.0
if ! command -v node >/dev/null || [ "$(node --version)" != "$node_version" ]; then
    case "$(uname -m)" in
        aarch64) architecture=arm64 ;;
        x86_64) architecture=x64 ;;
        *) echo 'Unsupported Node architecture' >&2; exit 1 ;;
    esac
    archive="node-$node_version-linux-$architecture.tar.xz"
    download=$(mktemp -d)
    trap 'rm -rf "$download"' EXIT HUP INT TERM
    base="https://nodejs.org/dist/$node_version"
    curl -fsSL "$base/$archive" -o "$download/$archive"
    curl -fsSL "$base/SHASUMS256.txt" -o "$download/SHASUMS256.txt"
    # 対象アーカイブの SHA-256 を照合してから展開する。
    (
        cd "$download"
        awk -v name="$archive" '$2 == name {print; found=1} END {if (!found) exit 1}' SHASUMS256.txt |
            sha256sum -c -
    )
    # バージョンごとに配置し、通常のコマンド名から固定バージョンを参照できるようにする。
    sudo -n mkdir -p "/opt/node-$node_version"
    sudo -n tar -xJf "$download/$archive" --strip-components=1 -C "/opt/node-$node_version"
    for binary in node npm npx; do
        sudo -n ln -sfn "/opt/node-$node_version/bin/$binary" "/usr/local/bin/$binary"
    done
fi

if ! command -v tsc >/dev/null; then
    sudo -n npm install -g --prefix /usr/local --ignore-scripts --no-audit --no-fund typescript@5.9.3
fi

node --version
npm --version
python3 --version
git --version
tsc --version
