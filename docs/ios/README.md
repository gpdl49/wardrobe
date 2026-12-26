# Wardrobe for iPhone and iPad

The native SwiftUI app signs in with Zitadel and calls
`https://wardrobe-api.vidur.xyz/api/` with an access token. Browser and QR
links use `https://wardrobe.vidur.xyz`.

| Doc | What |
|-----|------|
| [api-contract.md](api-contract.md) | Names, auth, request rules, photos, uploads, deep links, server additions, screen → endpoint map |
| [development-plan.md](development-plan.md) | Work packages, file ownership, per-package contracts and acceptance tests, review and release sequence |
| [setup.md](setup.md) | GitHub checks, Xcode Cloud setup and TestFlight delivery |

## How it works

```
iPhone / iPad                         Centerpoint (wardrobe-system pod)
┌──────────────────────────┐          ┌───────────────────────────────────┐
│ SwiftUI app              │  HTTPS   │ native gateway :4181              │
│  ├ AuthSession (OIDC)    │          │  verifies Zitadel access token    │
│  ├ LiveWardrobeAPI ──────┼─────────►│        │ X-Forwarded-User/Groups  │
│  ├ UploadQueue ──┐       │          │        ▼                          │
│  └ ImagePipeline │       │          │ Next.js app 127.0.0.1:3000        │
└──────────────────┼───────┘          │ Next.js app 127.0.0.1:3000        │
                   │ presigned PUT/GET└───────────────────────────────────┘
                   ▼
             S3 centerpoint-wardrobe-photos
```

- **Sign-in** uses SharedOIDC with the native `wardrobe-ios` Zitadel client and
  `ASWebAuthenticationSession`. The app uses the Keychain for its credentials.
  The gateway checks the signed project roles and binds UserInfo to the token
  subject, so the app server receives the same user identity as the browser.
- **Photos**: captured with the camera (or picked from the library),
  converted to JPEG on the device, queued on disk and uploaded with presigned
  PUTs that survive app restarts and dead zones in the loft. Display images
  come through `GET /api/photos/{id}/{variant}` redirects, cached on disk.
- **Cropping**: item creation and packing use the full-screen
  [Mantis](https://github.com/guoyingtao/Mantis) editor (MIT, pinned in
  `ios/project.yml`) for draggable crop edges, pan/zoom, rotation and aspect
  ratios. “Use original” keeps the input bytes; a confirmed crop becomes JPEG.
- **QR labels**: the in-app scanner (VisionKit) and universal links both
  resolve `https://wardrobe.vidur.xyz/l/<ownerId>/<code>`; the server serves
  `/.well-known/apple-app-site-association` for that.
- **Phone and tablet**: one universal binary. `TabView` with
  `.sidebarAdaptable` is a tab bar on iPhone and a sidebar on iPad; screens
  use size classes for multi-column grids and side-by-side detail layouts on
  iPad (all orientations, Split View and Stage Manager).
- **CI and delivery** use one GitHub-hosted job for builds and unit tests,
  and Xcode Cloud for signed archives, TestFlight and App Store delivery.

## Code layout

```
ios/
  project.yml                 XcodeGen spec (Wardrobe.xcodeproj is generated, gitignored)
  Package.resolved            App lockfile for ios-shared and Mantis; copied into the generated project
  ci_scripts/                Xcode Cloud project generation
  scripts/install-package-resolved.sh  Installs Package.resolved after XcodeGen
  App/Sources/                SwiftUI app: AppModel, Router, RootView, Features/*, UI/*
  App/Resources/              Asset catalog
  AppTests/                   App unit tests (Swift Testing, simulator)
  Packages/WardrobeKit/       Platform-independent core (swift test on the Mac)
    Sources/WardrobeKit/      Models, API, Auth, Upload, Images, Util
    Sources/WardrobeKitTesting/  FixtureWardrobeAPI for previews and tests
```

Local commands: `mise run ios:generate`, `mise run ios:test-kit`,
`mise run ios:test`. In DEBUG builds the app also accepts the launch
arguments `-fixtures` (in-memory data, signed in) and
`-devServer http://localhost:3000` (a local `AUTH_MODE=dev` server, no
sign-in).

The `Wardrobe` scheme runs fixture UI tests; local-server tests are skipped
unless the `WardrobeLocalReview` or `WardrobeOfflineReview` scheme is used.
Those tests require a seeded dev server and the disposable review data named
in `ios/UITests/LocalServerTests.swift`. The external-link and offline tests
print prompts for the corresponding `simctl openurl` and server stop/restart
steps; run them individually when performing those manual checks.
