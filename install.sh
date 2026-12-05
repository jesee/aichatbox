#!/usr/bin/env bash
set -euo pipefail

SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
UUID="ai-chatbox@local.dev"
DEST_DIR="${HOME}/.local/share/gnome-shell/extensions/${UUID}"

glib-compile-schemas "${SRC_DIR}/schemas"

mkdir -p "$(dirname "${DEST_DIR}")"
if [ -L "${DEST_DIR}" ] || [ -e "${DEST_DIR}" ]; then
    rm -rf "${DEST_DIR}"
fi
ln -s "${SRC_DIR}" "${DEST_DIR}"

echo "Installed ${UUID} -> ${DEST_DIR}"
echo "Enable with: gnome-extensions enable ${UUID}"
