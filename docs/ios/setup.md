# Wardrobe iOS CI and delivery

GitHub Actions runs one hosted macOS job, **Test iOS**, for pull requests and
pushes to `main` that touch `ios/**` or `.github/workflows/ios.yaml`. It builds
the app and runs app unit tests on one iPhone simulator, plus the WardrobeKit
unit tests on the same runner. New commits cancel the previous run for the same
PR. Linux CI and container publishing stay on GitHub Actions.

The required GitHub checks on `main` are `check` and `conventional`. **Test iOS**
is path-filtered and should stay optional so other PRs can merge. Xcode Cloud
handles iOS archives, signing, TestFlight and App Store build delivery. The
split is explicit. A queued GitHub job stays on GitHub. Use a separate scheduled
or manually started Xcode Cloud workflow for UI tests and additional devices if
needed. Apple Developer Program membership includes 25 Xcode Cloud compute hours
per month. Unused hours expire at the end of the month.

## App Store Connect cutover

1. In **App Store Connect → Apps → Wardrobe → Xcode Cloud → Manage Workflows**,
   check the existing workflows. Confirm the product is `xyz.vidur.wardrobe`
   under team `2J2LYH5QBS`, with Associated Domains enabled on the explicit App
   ID, and the source repository is `gpdl49/wardrobe`. If the product has never
   been onboarded, run `mise run ios:generate`, open `ios/Wardrobe.xcodeproj`
   and start setup from Xcode’s **Product → Xcode Cloud** menu. Give Xcode Cloud
   access to the repository as part of setup. [Apple’s first workflow guide](https://developer.apple.com/documentation/xcode/configuring-your-first-xcode-cloud-workflow)
2. Edit or create the delivery workflow with the settings below. Disable any
   duplicate PR or all-branch workflow for this product. Keep automatic
   delivery paused until the validation build passes.
3. Under **Xcode Cloud → Settings → Build Number**, set **Next Build Number**
   above the highest build previously uploaded for the current marketing
   version in TestFlight if the Cloud counter is lower. Xcode Cloud assigns
   subsequent build numbers. release-please still owns `MARKETING_VERSION` in
   `ios/project.yml`. [Apple’s build-number instructions](https://developer.apple.com/documentation/xcode/setting-the-next-build-number-for-xcode-cloud-builds/)
4. Before merging the cutover PR, manually start the delivery workflow on the
   trusted migration branch. Confirm **Post-Clone** generates
   `ios/Wardrobe.xcodeproj` and the shared `Wardrobe` scheme, **Archive** succeeds,
   and Apple processes the signed build. Confirm the version and build number,
   install from internal TestFlight, sign in and open a Wardrobe universal link.
   Apple warns that generated projects can fail before the build. If Cloud
   reports that the project or scheme is missing before the hook can run,
   resolve the project reference in Xcode Cloud before merging. The hook also
   copies `ios/Package.resolved` into the generated project. Xcode Cloud does
   not resolve packages automatically, and that lockfile pins Mantis 3.1.1 and
   ios-shared.
5. After the cutover lands on `main`, activate the branch start condition. The
   GitHub release driver and upload job are removed by the cutover. Once the
   Cloud lane is working and the old credentials have no other consumers,
   retire the legacy GitHub `ios-testflight` environment, `ASC_KEY_ID`,
   `ASC_ISSUER_ID`, `ASC_KEY_P8`, `IOS_OIDC_CLIENT_ID` and
   `WARDROBE_NATIVE_RELEASE_READY`. Revoke the dedicated `wardrobe-ci` API key
   if it is no longer used.

### Delivery workflow settings

| Setting | Value |
|---|---|
| Project and scheme | `ios/Wardrobe.xcodeproj`, `Wardrobe` |
| General | Enable **Restrict Editing** for App Store eligibility |
| Environment | Xcode 27.2, clean build, `IOS_OIDC_CLIENT_ID` set to the public Zitadel `wardrobe-ios` client ID |
| Start conditions | **Branch Changes** on `main` only, with **Custom Conditions → Files and Folders** watching `ios/`. Keep manual starts available for release retries. |
| Actions | One **Archive** for iOS, scheme `Wardrobe` (Release), **Deployment Preparation → TestFlight and App Store** |
| Post-actions | **TestFlight Internal Testing** for group `Owner`. In **TestFlight → Internal Testing**, create the group and add the account holder if needed. |

Copy the native client ID from the Zitadel console under **Projects →
homestacks → Applications → wardrobe-ios**. The post-clone hook installs
checksum-pinned XcodeGen and embeds the client ID without changing the tracked
project spec. Keep automatic signing enabled. Xcode Cloud manages distribution
signing and upload without an App Store Connect key in GitHub. Confirm the
native gateway at `https://wardrobe-api.vidur.xyz/api/me` accepts a Wardrobe
native session before enabling regular delivery.
[Apple’s distribution workflow guide](https://developer.apple.com/documentation/xcode/creating-a-workflow-that-builds-your-app-for-distribution)

A green archive and TestFlight delivery makes the build available for App Store
submission. For a production release, select the processed build on the
matching App Store version in App Store Connect, complete the listing, and
submit for App Review. TestFlight builds expire after 90 days.
[Apple’s build selection guide](https://developer.apple.com/help/app-store-connect/manage-builds/choose-a-build-to-submit/)

## Local device build

```fish
mise run ios:generate
open ios/Wardrobe.xcodeproj
```

In Xcode, sign in under **Settings → Accounts**, select team Vidur Butalia and
run on the connected device. Automatic signing creates a development profile.
Enable Developer Mode on the device if prompted.
