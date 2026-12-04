#!/usr/bin/env bash
# Builds Kuroko, signs it with this Mac's Apple Development certificate and installs it as /Applications/Kuroko.app.
# Every build is signed with the same certificate, so macOS keeps the permissions it gave an earlier build.
# Run it with `pnpm build:local`. It refuses to run while Kuroko is running.

set -euo pipefail

readonly APP_NAME="Kuroko"
readonly INSTALLED_APP="/Applications/${APP_NAME}.app"
# A line of `security find-identity`: its number, the certificate's SHA-1, then the certificate's name in quotes.
readonly IDENTITY_PATTERN='^[[:space:]]*[0-9]+\)[[:space:]]+([0-9A-F]{40})[[:space:]]+"(Apple Development: [^"]+)"'

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
readonly REPO_ROOT
readonly BUILT_APP="${REPO_ROOT}/apps/desktop/release/mac-arm64/${APP_NAME}.app"

fail() {
  printf 'build:local: %s\n' "$1" >&2
  exit 1
}

# An app whose bundle is replaced while it runs carries on with files that are no longer there.
refuse_while_running() {
  local status=0
  pgrep -x "${APP_NAME}" >/dev/null || status=$?
  case "${status}" in
    0) fail "${APP_NAME} is running. Quit it from its menu bar icon, then run this again." ;;
    1) ;;
    *) fail "Could not tell whether ${APP_NAME} is running: pgrep exited with ${status}." ;;
  esac
}

refuse_while_running

identities="$(security find-identity -v -p codesigning)"
identity_hash=""
identity_name=""
while IFS= read -r line; do
  if [[ "${line}" =~ ${IDENTITY_PATTERN} ]]; then
    identity_hash="${BASH_REMATCH[1]}"
    identity_name="${BASH_REMATCH[2]}"
    break
  fi
done <<<"${identities}"
if [[ -z "${identity_hash}" ]]; then
  fail "Your keychain has no valid \"Apple Development\" signing identity. Create one in Xcode's Accounts settings, then run this again."
fi

cd "${REPO_ROOT}"

echo "Building ${APP_NAME}"
pnpm build

echo "Packaging and signing with ${identity_name}"
# electron-builder signs with the certificate CSC_NAME names, and here it fails rather than leave the app unsigned.
CSC_NAME="${identity_name}" pnpm --filter @kuroko/desktop exec electron-builder --config.forceCodeSigning=true

echo "Verifying the signature"
[[ -d "${BUILT_APP}" ]] || fail "electron-builder left no app at ${BUILT_APP}."
codesign --verify --deep --strict "${BUILT_APP}"
codesign --verify -R="certificate leaf = H\"${identity_hash}\"" "${BUILT_APP}" ||
  fail "${BUILT_APP} is not signed with ${identity_name}."

# Kuroko may have been started while this was building.
refuse_while_running

echo "Installing ${INSTALLED_APP}"
# The copy is made beside its destination and checked there: the old app goes only once its replacement is ready.
staging="$(mktemp -d "/Applications/.${APP_NAME}.XXXXXX")"
trap 'rm -rf "${staging}"' EXIT
ditto "${BUILT_APP}" "${staging}/${APP_NAME}.app"
codesign --verify --deep --strict "${staging}/${APP_NAME}.app"
rm -rf "${INSTALLED_APP}"
mv "${staging}/${APP_NAME}.app" "${INSTALLED_APP}"

echo "Installed ${INSTALLED_APP}, signed with ${identity_name}."
