#!/usr/bin/env bash
# Builds Kuroko and packages it as a disk image for an Apple Silicon Mac, to be handed out in a GitHub release.
# The release workflow (.github/workflows/release.yml) runs it with the version to release: `bash scripts/package-release.sh 0.1.1`.
#
# The app is signed ad hoc, with no certificate, since the runner has none. So macOS asks before it first opens the app, and
# takes each version for a new app: it asks again for the microphone, the screen and the Keychain. `pnpm build:local` signs
# with this Mac's own certificate instead, and macOS keeps what it allowed from one build to the next.

set -euo pipefail

readonly APP_NAME="Kuroko"
readonly VERSION_PATTERN='^[0-9]+\.[0-9]+\.[0-9]+$'

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
readonly REPO_ROOT

fail() {
  printf 'package-release: %s\n' "$1" >&2
  exit 1
}

[[ $# -eq 1 && "$1" =~ ${VERSION_PATTERN} ]] || fail "Give the version to package, as three numbers such as 0.1.1."
readonly VERSION="$1"
readonly RELEASE_DIR="${REPO_ROOT}/apps/desktop/release"
readonly BUILT_APP="${RELEASE_DIR}/mac-arm64/${APP_NAME}.app"
readonly IMAGE="${RELEASE_DIR}/${APP_NAME}-${VERSION}-arm64.dmg"

cd "${REPO_ROOT}"

echo "Building ${APP_NAME} ${VERSION}"
pnpm build

echo "Packaging a disk image, signed ad hoc"
# Beyond electron-builder.yml, which makes the bare app for this Mac:
# - a disk image of the app, in place of the app alone;
# - the version written into the packaged package.json, which the app and its Info.plist report;
# - "-" as the identity, which signs ad hoc. The hardened runtime would then refuse every library signed ad hoc, Electron's
#   own among them, and the app could not start: it is off. It matters to Apple's notarization, which this build has not.
pnpm --filter @kuroko/desktop exec electron-builder --mac dmg --arm64 \
  -c.extraMetadata.version="${VERSION}" -c.mac.identity=- -c.mac.hardenedRuntime=false

echo "Verifying"
[[ -f "${IMAGE}" ]] || fail "electron-builder left no disk image at ${IMAGE}."
hdiutil verify -quiet "${IMAGE}"
codesign --verify --deep --strict "${BUILT_APP}"
codesign --display --verbose "${BUILT_APP}" 2>&1 | grep -qx 'Signature=adhoc' || fail "${BUILT_APP} is not signed ad hoc."
reported="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "${BUILT_APP}/Contents/Info.plist")"
[[ "${reported}" == "${VERSION}" ]] || fail "${BUILT_APP} reports version ${reported}, not ${VERSION}."

echo "Packaged ${IMAGE}"
