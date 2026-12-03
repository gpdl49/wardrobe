#!/usr/bin/env bash
set -euo pipefail

fail() {
  printf '%s\n' "$*" >&2
  exit 1
}

plist_value() {
  /usr/bin/plutil -extract "$2" raw -expect string -o - "$1"
}

verify_metadata() {
  local info="$1/Info.plist"
  [[ "$(plist_value "$info" CFBundleIdentifier)" == xyz.vidur.wardrobe ]] ||
    fail "Unexpected Wardrobe bundle ID"
  [[ "$(plist_value "$info" CFBundleShortVersionString)" == "$marketing_version" ]] ||
    fail "Wardrobe marketing version does not match the release manifest"
  [[ "$(plist_value "$info" WardrobeBaseURL)" == https://wardrobe.vidur.xyz ]] ||
    fail "Wardrobe archive has an unexpected browser and QR origin"
  [[ "$(plist_value "$info" WardrobeAPIBaseURL)" == https://wardrobe-api.vidur.xyz ]] ||
    fail "Wardrobe archive has an unexpected native API origin"
}

marketing_version="$(python3 -c 'import json; print(json.load(open(".release-please-manifest.json"))["."])')"

case "${1:-}" in
  archive)
    [[ $# -eq 4 ]] || fail "Usage: $0 archive MODE ARCHIVE_PATH BUILD_NUMBER"
    mode="$2"
    archive="$3"
    build_number="$4"
    [[ "$build_number" =~ ^[1-9][0-9]*$ ]] || fail "Wardrobe requires a positive build number"
    case "$mode" in
      verify-unsigned)
        client_id="${IOS_OIDC_CLIENT_ID:-wardrobe-unsigned-fixture}"
        signing=(CODE_SIGNING_ALLOWED=NO)
        ;;
      verify-signed|upload)
        : "${IOS_OIDC_CLIENT_ID:?Set the Wardrobe native Zitadel client ID}"
        : "${IOS_DEVELOPMENT_TEAM:?Set the Wardrobe Apple development team}"
        : "${ASC_KEY_PATH:?Missing App Store Connect key file}"
        : "${ASC_KEY_ID:?Missing App Store Connect key ID}"
        : "${ASC_ISSUER_ID:?Missing App Store Connect issuer}"
        client_id="$IOS_OIDC_CLIENT_ID"
        signing=(
          "DEVELOPMENT_TEAM=$IOS_DEVELOPMENT_TEAM"
          CODE_SIGNING_ALLOWED=YES
          -allowProvisioningUpdates
          -authenticationKeyPath "$ASC_KEY_PATH"
          -authenticationKeyID "$ASC_KEY_ID"
          -authenticationKeyIssuerID "$ASC_ISSUER_ID"
        )
        ;;
      *) fail "Unsupported release mode: $mode" ;;
    esac
    xcodebuild archive \
      -project "${IOS_PROJECT:?Missing IOS_PROJECT}" \
      -scheme "${IOS_SCHEME:?Missing IOS_SCHEME}" \
      -configuration Release \
      -destination 'generic/platform=iOS' \
      -archivePath "$archive" \
      "CURRENT_PROJECT_VERSION=$build_number" \
      "WARDROBE_OIDC_CLIENT_ID=$client_id" \
      "${signing[@]}" \
      -quiet

    app="$archive/Products/Applications/Wardrobe.app"
    verify_metadata "$app"
    [[ "$(plist_value "$app/Info.plist" CFBundleVersion)" == "$build_number" ]] ||
      fail "Wardrobe archive has an unexpected build number"
    [[ "$(plist_value "$app/Info.plist" WardrobeOIDCClientID)" == "$client_id" ]] ||
      fail "Wardrobe archive has an unexpected native client ID"
    sdk="$(plist_value "$app/Info.plist" DTSDKName)"
    [[ "$sdk" =~ ^iphoneos27\.2(\.[0-9]+)*$ ]] || fail "Wardrobe archive requires the iOS 27.2 SDK, found $sdk"
    ;;
  verify-ipa)
    [[ $# -eq 2 ]] || fail "Usage: $0 verify-ipa APP_PATH"
    app="$2"
    verify_metadata "$app"
    : "${IOS_DEVELOPMENT_TEAM:?Set the Wardrobe Apple development team}"
    entitlements="$(/usr/bin/codesign -d --entitlements :- "$app")"
    ENTITLEMENTS="$entitlements" python3 - "$IOS_DEVELOPMENT_TEAM" <<'PY'
import os
import plistlib
import sys

entitlements = plistlib.loads(os.environ["ENTITLEMENTS"].encode())
if entitlements.get("com.apple.developer.team-identifier") != sys.argv[1]:
    sys.exit("Wardrobe was signed by an unexpected team")
domains = set(entitlements.get("com.apple.developer.associated-domains", []))
if domains != {"applinks:wardrobe.vidur.xyz", "webcredentials:wardrobe.vidur.xyz"}:
    sys.exit("Wardrobe IPA lacks the expected associated domains")
PY
    ;;
  *) fail "Expected archive or verify-ipa" ;;
esac
