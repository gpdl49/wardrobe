# Wardrobe iOS: one-time setup (manual steps)

Everything here is done once, by hand, by the account holder. CI does the
rest: once native distribution is enabled, an eligible push to protected
`main` archives a signed build and uploads it to TestFlight automatically.

Commands are for fish (your terminal). Do the sections in order; 1–4 can be
done while the app is being built, 5 needs the homestacks PR merged.

## 0. What you end up with

| Where | Name | Kind | Value |
|-------|------|------|-------|
| GitHub `gpdl49/wardrobe` → Settings → Environments | `ios-testflight` | environment | Deployment allowed from the protected `main` branch |
| Settings → Secrets and variables → Actions → **Repository secrets** | `ASC_KEY_ID` | secret | App Store Connect API key ID (10 chars) |
| same | `ASC_ISSUER_ID` | secret | Issuer ID (UUID) |
| same | `ASC_KEY_P8` | secret | Full text of `AuthKey_<KEYID>.p8`, including the `-----BEGIN PRIVATE KEY-----` lines |
| Settings → Secrets and variables → Actions → **Variables** | `IOS_OIDC_CLIENT_ID` | variable | Client ID of the Zitadel app `wardrobe-ios` (not secret) |
| Apple Developer | App ID `xyz.vidur.wardrobe` | identifier | Associated Domains capability on |
| App Store Connect | App "Wardrobe" record | app | bundle `xyz.vidur.wardrobe` |
| App Store Connect → TestFlight | Internal group `Owner` | group | you as tester, automatic distribution on |

No certificates or provisioning profiles are created or stored by hand: CI
uses **cloud signing** (Xcode `-allowProvisioningUpdates` authenticated with
the API key creates and uses a cloud-managed Apple Distribution certificate
and an App Store provisioning profile). That is why the key needs the
**Admin** role.

Team: `2J2LYH5QBS` (Individual, Vidur Butalia), already in `ios/project.yml`.

## 1. Register the App ID

1. <https://developer.apple.com/account/resources/identifiers/list> → **+** →
   **App IDs** → **App** → Continue.
2. Description `Wardrobe`; Bundle ID **Explicit** `xyz.vidur.wardrobe`.
3. Capabilities: tick **Associated Domains**. Leave the rest off (no push, no
   iCloud). Continue → Register.

(Cloud signing would also create it, but the App Store Connect record in
step 2 needs the bundle ID to exist first, and the capability must be on for
universal links.)

## 2. Create the app record in App Store Connect

1. <https://appstoreconnect.apple.com/apps> → **+** → **New App**.
2. Platforms **iOS**. Name: App Store names are unique across the store and
   `Wardrobe` is almost certainly taken, so use e.g. **Wardrobe Centerpoint**
   (only shown in App Store Connect/TestFlight; the home-screen name stays
   "Wardrobe" from `CFBundleDisplayName`).
3. Primary language English (U.K.) or (U.S.); Bundle ID
   `xyz.vidur.wardrobe`; SKU `wardrobe-ios`; User Access **Full Access** →
   Create.
4. You never submit it for review. Nothing in "App Information"/"Pricing" is
   needed for internal TestFlight. If App Store Connect asks you to accept an
   updated agreement (Business → Agreements), accept the free-apps one.

## 3. Create the App Store Connect API key

1. <https://appstoreconnect.apple.com/access/integrations/api> → **Team
   Keys**. If the tab says you must request access, click **Request Access**
   (account holder only), accept, and reload.
2. **Generate API Key** (or **+**): name `wardrobe-ci`, access **Admin** →
   Generate. (Admin is required for cloud-managed signing certificates; App
   Manager can upload builds but cannot create them.)
3. Note the **Key ID** and the **Issuer ID** shown above the table.
4. **Download API Key** → `AuthKey_<KEYID>.p8`. It downloads once only.

## 4. Store the key in GitHub

The signed reusable job uses the `ios-testflight` environment. Under
**Deployment branches and tags**, select **Selected branches and tags** and
allow the branch `main`. Confirm this policy before dispatching a signed
run. The Wardrobe caller passes the repository Actions secrets by name.

When setting up or rotating the key, update the repository secrets:

```fish
cd ~/src/github.com/gpdl49/wardrobe
gh secret set ASC_KEY_ID --body 'XXXXXXXXXX'
gh secret set ASC_ISSUER_ID --body 'xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx'
gh secret set ASC_KEY_P8 < ~/Downloads/AuthKey_XXXXXXXXXX.p8
gh secret list
gh api repos/gpdl49/wardrobe/environments/ios-testflight/deployment-branch-policies --jq '.branch_policies[] | [.type, .name] | @tsv'
```

The checks above show secret names and the branch policy. A successful
`verify-signed` run confirms that the key can sign and export the app.

Then move the `.p8` into 1Password (as a document) and delete it from
Downloads: `rm ~/Downloads/AuthKey_*.p8`.

## 5. Zitadel client ID → GitHub variable (after the homestacks PR merges)

The homestacks PR adds the native Zitadel app `wardrobe-ios` (Crossplane,
`clusters/sinkhole/crossplane-system/zitadel-apps/51-oidc-wardrobe-ios.yaml`)
and configures JWT access tokens and Wardrobe roles for the native gateway.
Once Flux has applied it, read the generated client ID, either in the
Zitadel console (<https://z.vidur.xyz/ui/console> → Projects → homestacks →
Applications → `wardrobe-ios` → Client ID) or:

```fish
kubectl --context vidur-centerpoint -n wardrobe-system get secret wardrobe-ios-oidc -o jsonpath='{.data.client_id}' | base64 -d; echo
```

and store it:

```fish
gh variable set IOS_OIDC_CLIENT_ID --body '<client id>'
```

CI fails fast with a clear message while this variable is missing.

## 6. TestFlight

1. App Store Connect → your app → **TestFlight** → **Internal Testing** →
   **+** → group `Owner`. Turn on **Automatically distribute builds** (in the
   group's settings).
2. Add testers → yourself (the account holder is already an App Store
   Connect user).
3. On the iPhone and the iPad: install **TestFlight** from the App Store,
   sign in with the same Apple ID, accept the invite email (once).
4. Export compliance is answered by the build itself
   (`ITSAppUsesNonExemptEncryption = NO`: only HTTPS), so builds go straight
   to "Ready to Test" after processing (5–15 minutes after the CI upload).

## 7. First build

Publish the gateway image, enable the native route in Homestacks, and verify
`https://wardrobe-api.vidur.xyz/api/me` with a Wardrobe native session before
enabling distribution. Verify signed export on `main` by dispatching with
`-f mode=verify-signed`.

When the native route is ready, set the repository Actions variable
`WARDROBE_NATIVE_RELEASE_READY=true`. An eligible main push uploads
automatically. To start an upload by hand:

```fish
gh workflow run ios.yaml --ref main
gh run watch
```

The build number is the existing workflow run number, and the version comes
from `MARKETING_VERSION` in `ios/project.yml`. Check the build's Apple
processing status in App Store Connect after the upload completes. When the
build is ready, open TestFlight → Wardrobe → Install and sign in again.

## Local builds on your own devices (optional)

For a debug build straight from the Mac (no TestFlight):

```fish
cd ~/src/github.com/gpdl49/wardrobe
mise run ios:generate       # xcodegen → ios/Wardrobe.xcodeproj
open ios/Wardrobe.xcodeproj
```

In Xcode: Settings → Accounts → add your Apple ID (team "Vidur Butalia"),
select the device, Run. Automatic signing creates a development profile for
connected devices. Enable Developer Mode on the device when iOS asks
(Settings → Privacy & Security → Developer Mode).

## Costs and limits

- Wardrobe's public repository runs iOS checks and builds on GitHub-hosted
  macOS runners using the shared hosted profile.
- TestFlight builds expire after 90 days; any new build resets it.

## Rotating or revoking

- API key: App Store Connect → Integrations → revoke `wardrobe-ci`, generate
  a new one, redo section 4.
- Cloud-managed certificates: Certificates, Identifiers & Profiles →
  Certificates; revoking one just makes the next CI run create another.
