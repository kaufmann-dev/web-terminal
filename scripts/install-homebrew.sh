#!/usr/bin/env bash

set -Eeuo pipefail

readonly HOMEBREW_INSTALLER_URL="https://raw.githubusercontent.com/Homebrew/install/e09ddecb4d4f4a3e776c00c62e010276133d1eed/install.sh"
readonly HOMEBREW_INSTALLER_SHA256="34090c61925f5d5c4caca7f1f7089efac33056b1603b4d62b4671d8d22f28fb3"
readonly brew_prefix="${HOME:?}/.linuxbrew"

if (( EUID == 0 )); then
  printf 'Homebrew setup requires the terminal user.\n' >&2
  exit 1
fi

if [[ -x "$brew_prefix/bin/brew" ]] && "$brew_prefix/bin/brew" --version >/dev/null 2>&1; then
  exit 0
fi

installer="$(mktemp)"
trap 'rm -f -- "$installer"' EXIT

curl --fail --location --silent --show-error --retry 2 --max-time 30 \
  --output "$installer" "$HOMEBREW_INSTALLER_URL"
printf '%s  %s\n' "$HOMEBREW_INSTALLER_SHA256" "$installer" | sha256sum --check --strict
NONINTERACTIVE=1 HOMEBREW_NO_SUDO=1 bash "$installer" --path "$brew_prefix"
