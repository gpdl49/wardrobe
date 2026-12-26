#!/bin/bash
set -euo pipefail

cd "${CI_PRIMARY_REPOSITORY_PATH:?Xcode Cloud did not provide the repository path}/ios"

sdk=$(xcrun --sdk iphoneos --show-sdk-version)
if [[ "$sdk" != 27.2 ]]; then
  echo "Select Xcode 27.2 for Wardrobe delivery. Found iOS SDK $sdk." >&2
  exit 1
fi

# Xcode Cloud injects its build number and manages distribution signing.
# Keep the marketing version and all other project settings in project.yml.
if [[ -z "${IOS_OIDC_CLIENT_ID:-}" || ! "$IOS_OIDC_CLIENT_ID" =~ ^[[:alnum:]_@.-]+$ ]]; then
  echo "Set IOS_OIDC_CLIENT_ID to the public Wardrobe Zitadel client ID in the Xcode Cloud workflow." >&2
  exit 1
fi

tool_dir=$(mktemp -d)
spec=$(mktemp "$PWD/.cloud-project.XXXXXXXX.yml")
trap 'rm -rf -- "$tool_dir"; rm -f -- "$spec"' EXIT

version=2.46.0
curl --fail --silent --show-error --location --retry 3 \
  "https://github.com/yonaskolb/XcodeGen/releases/download/$version/xcodegen.zip" \
  --output "$tool_dir/xcodegen.zip"
(
  cd "$tool_dir"
  echo '4d9e34b62172d645eed6457cac13fc222569974098ef4ee9c3368bedf0196806  xcodegen.zip' | shasum -a 256 -c
  unzip -q xcodegen.zip
)

# Preserve the spec directory so XcodeGen resolves source and package paths.
sed "s/^    WARDROBE_OIDC_CLIENT_ID: \"\"$/    WARDROBE_OIDC_CLIENT_ID: \"$IOS_OIDC_CLIENT_ID\"/" project.yml > "$spec"
grep -Fxq "    WARDROBE_OIDC_CLIENT_ID: \"$IOS_OIDC_CLIENT_ID\"" "$spec"
"$tool_dir/xcodegen/bin/xcodegen" generate --spec "$spec" --project "$PWD"
"$PWD/scripts/install-package-resolved.sh"
