# Wardrobe iOS: API contract

The contract between the native iOS client (`ios/`) and the Wardrobe server.
It extends, and never contradicts, the build contract in
[`docs/wardrobe.md` in gpdl49/homestacks](https://github.com/gpdl49/homestacks/blob/main/docs/wardrobe.md)
("Interfaces"), whose "Native iOS client" section carries the server-side and
infrastructure half of this document. Change both together.

The HTTP API itself is unchanged: the app uses exactly the endpoints, bodies,
rules and error codes the web client uses. Sources of truth, in order:

1. `docs/wardrobe.md` (homestacks) "HTTP API" and "Rules".
2. `lib/api/types.ts`: response shapes. The Swift models in
   `ios/Packages/WardrobeKit/Sources/WardrobeKit/Models/` mirror it field for
   field; when it changes, change the Swift models in the same PR.
3. `lib/<feature>/schema.ts`: request bodies and query parameters (zod).

## Names

| Thing | Value |
|-------|-------|
| Bundle ID | `xyz.vidur.wardrobe` |
| App name | Wardrobe |
| Apple team | `2J2LYH5QBS` (Individual, Vidur Butalia) |
| App ID (team + bundle) | `2J2LYH5QBS.xyz.vidur.wardrobe` |
| Devices | iPhone and iPad (`TARGETED_DEVICE_FAMILY = 1,2`), all orientations on iPad, portrait on iPhone |
| Minimum iOS | 26.0 |
| Toolchain | Xcode 27.2, Swift 6 language mode, strict concurrency |
| API base URL | `https://wardrobe-api.vidur.xyz/api/` (origin from build setting `WARDROBE_API_BASE_URL`, Info.plist key `WardrobeAPIBaseURL`) |
| Browser and QR origin | `https://wardrobe.vidur.xyz` (build setting `WARDROBE_BASE_URL`, Info.plist key `WardrobeBaseURL`) |
| OIDC issuer | `https://z.vidur.xyz` (build setting `WARDROBE_OIDC_ISSUER`, Info.plist `WardrobeOIDCIssuer`) |
| OIDC client | Zitadel app `wardrobe-ios`, native, PKCE, no secret. Its client ID is the build setting `WARDROBE_OIDC_CLIENT_ID` (Info.plist `WardrobeOIDCClientID`), supplied in CI by the GitHub Actions variable `IOS_OIDC_CLIENT_ID` |
| Redirect URI | `xyz.vidur.wardrobe://oauth/callback` |
| Post-logout redirect | `xyz.vidur.wardrobe://oauth/logout` |
| Scopes | `openid email profile offline_access urn:zitadel:iam:org:project:id:382791829931688161:aud` |
| Universal links | `applinks:wardrobe.vidur.xyz`, paths `/l/*` |
| URL scheme (deep links) | `xyz.vidur.wardrobe` (also the OAuth callback scheme) |

## Authentication

The app uses SharedOIDC for authorization code with PKCE and signed ID-token
validation. The system sign-in sheet can reuse the existing Zitadel browser
session. Wardrobe sends the Zitadel access token as a Bearer credential to the
native API origin. The gateway verifies the token, checks the Wardrobe native
client ID and Homestacks project audience, binds UserInfo to the verified
subject, and passes the signed Wardrobe roles to the app server. The browser
and QR links use the browser origin.

- The new Keychain service is `xyz.vidur.wardrobe.auth.native-api`
  (`kSecClassGenericPassword`, `kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`).
  It holds SharedOIDC credentials. Sign in again after upgrading.
- The token store refreshes on access-token expiry or within five minutes
  when a refresh token is available. Concurrent requests share a refresh.
  The app persists the rotated token and keeps any previous refresh token that
  SharedOIDC carries forward when Zitadel omits a replacement.
- A 401 triggers one refresh and one retry. A second 401 or an invalid
  refresh grant ends the session. Provider outages preserve credentials.
  The gateway reports issuer failures as JSON 503.
- `GET /api/me` supplies the member's profile and roles. A 403 there means
  the account lacks the `wardrobe` role, and the app shows the access screen.
- Sign-out clears local credentials, attempts refresh-token revocation, and
  opens the issuer's end-session page. The upload queue pauses and keeps that
  user's work.
- `GET /api/healthz` is unauthenticated. The native gateway returns 204.
- The app checks photo download and upload URLs against the configured
  storage origin and SigV4 query parameters. It makes the storage request in
  a separate session with cookies and credential storage disabled and
  redirects blocked. The debug local-server option uses MinIO on port 9000.

## Requests

- JSON bodies, `Content-Type: application/json`, `Accept: application/json`.
- Dates: ISO 8601 with fractional seconds (`2026-11-15T08:00:00.000Z`);
  decode with and without fractional seconds.
- Unknown JSON fields are ignored; unknown enum values decode to an
  `.unknown(String)` case rather than failing the whole response.
- Optional request fields that are absent are omitted from the JSON; a field
  explicitly set to null (e.g. `PATCH /items/{id} {locationId: null}`) is sent
  as `null`. The Swift request types model this with a tri-state
  (`Patch<T>`: `.unset`, `.null`, `.value(T)`).
- `User-Agent: Wardrobe-iOS/<CFBundleShortVersionString> (<build>; iOS <version>; <model>)`.
- Timeouts: 30 s per request, 120 s for photo PUTs.
- Errors: every non-2xx is thrown as `APIError(status, error, message)`.
  A non-JSON body becomes `error: "http_<status>"`. Transport failures are
  `APIError(status: 0, error: "network")`.
- Retryable (same request, same `Idempotency-Key`): status 0, 408, 425, 429,
  5xx, 409 `idempotency_in_progress` (honour `Retry-After`). Everything else is
  permanent.
- `Idempotency-Key`: a UUID v4 string chosen when the user action is created
  and persisted with it, for every `POST /items`, `POST /photos` and
  `POST /sessions`. A retry sends the byte-identical body (encode once, keep
  the `Data`).

## Photos

- **Kinds**: item photos are `main` (the front, shown as "Front"), `back`,
  `label` and `detail`; `PhotoKind.itemKinds` lists them in display order.
  The detail carousel badges each photo with its kind. `PhotoKind` is an open
  enum, so a kind this build doesn't know still decodes.
- **Capture → upload**: the app converts every capture to JPEG on the device
  (ImageIO, longest edge 2400 px, quality 0.85, orientation applied, EXIF/GPS
  stripped) before `POST /api/photos {itemId?, kind, contentType: "image/jpeg",
  size}`. It then `PUT`s the bytes to `uploadUrl` with exactly
  `uploadHeaders` and **no** `Authorization` header, then calls
  `POST /api/photos/{id}/complete`. HEIC is never uploaded (the server 422s it).
- **Expired upload URL**: an S3 403 on the PUT means the presigned URL
  expired; re-`POST /api/photos` with the same Idempotency-Key and body to get
  a fresh `uploadUrl` (contract: a replay of a pending photo returns a new URL).
- **Display**: `GET /api/photos/{id}/{variant}` answers 302 to a presigned S3
  URL. The API client must not follow that redirect with the bearer token
  attached (S3 rejects a request carrying two auth mechanisms, and the token
  must not leave our host): its `URLSessionTaskDelegate` stops the redirect,
  reads `Location`, and the image loader fetches that URL with a separate
  session that has no auth. A 404 means "not ready yet".
- **Cache**: photo bytes are immutable per `(photoId, variant)`, so the image
  loader caches them on disk (`Caches/photos/<photoId>/<variant>`, LRU,
  500 MB cap) and in memory. Presigned URLs are not cached past 4 minutes.
- **Remove background** queues an optional job via `POST /api/photos/{id}/background`
  for a ready `main` or `back` photo (`PhotoKind.isGarment`). While `PhotoDTO.backgroundStatus` is `queued`,
  poll the item detail. On `ready`, use `cutout-display` and `cutout-thumb` as
  separate cache variants. Cutouts are cropped to the garment at 4:5 with a
  margin, so draw them aspect-fit (never fill). On `skipped` or `failed`,
  show the ordinary photo and offer to try again (the same POST re-queues it).
- **Placeholders**: show the photo's `blurhash` (decoded on device) until the
  thumb loads; `status != ready` shows a progress placeholder and the app polls
  `GET /api/items/{id}` every 2 s (max 60 s) while a photo of an open item is
  `pending`/`processing`.

## Uploads (offline queue)

Mirrors `lib/client/upload/queue.ts`. A capture becomes an `UploadJob`
persisted as JSON in `Application Support/uploads/<userSub>/<jobId>.json`
(the JPEG next to it) before any network call. Steps, each persisted on
success: `prepare` (JPEG) → `createItem` (only when the job creates an item;
`POST /items` with its key) → `createPhoto` (`POST /photos` with its key) →
`upload` (PUT) → `complete` → `updateItem` (when quick fields changed after
capture). Retryable failures back off (1 s doubling, jitter, cap 60 s);
permanent failures mark the job `failed` with the error for the user to retry
or discard. The queue runs on launch, on `scenePhase == .active`, and when
`NWPathMonitor` reports a satisfied path; it pauses when signed out and only
runs jobs of the signed-in `sub`. A finished job deletes its files.

A new item with several photos is one `.newItem` job (the first filled slot:
Front, then Back, Label, Details) plus one `.afterJob(<that job id>)` job per
other photo. An `.afterJob` job waits, without counting as due, until its
parent has created the item, then takes that item id (persisted at once) and
runs like an `.item` job; jobs of one item run one at a time, so the first
photo completes first and becomes the cover. Retrying a failed parent releases
its waiting photos; discarding it discards them; an `.afterJob` job whose
parent is gone without an item fails.

## Deep links

| Input | Resolves to |
|-------|-------------|
| `https://wardrobe.vidur.xyz/l/<ownerId>/<code>` (universal link or scanned QR) | `GET /api/locations/by-code/<code>?owner=<ownerId>` → location screen. 404 → "Not found or not shared with you"; if `ownerId == me.id`, offer "Create location <code>". |
| `xyz.vidur.wardrobe://location/<id>` | location screen |
| `xyz.vidur.wardrobe://item/<id>` | item screen |
| Any other QR content | "Not a Wardrobe label" |

## Server additions (this repo)

| Route | Behaviour |
|-------|-----------|
| `GET /.well-known/apple-app-site-association` | Public (oauth2-proxy skip-auth route). `application/json`, `Cache-Control: public, max-age=3600`. Body: `{"applinks":{"details":[{"appIDs":[<IOS_APP_IDS…>],"components":[{"/":"/l/*"}]}]},"webcredentials":{"apps":[<IOS_APP_IDS…>]}}`. 404 when `IOS_APP_IDS` is unset or empty. |

New optional env var: `IOS_APP_IDS` (comma-separated `<team>.<bundle>`,
production value `2J2LYH5QBS.xyz.vidur.wardrobe`), parsed in `lib/env.ts`.

## Screens and their endpoints

| Screen | Endpoints |
|--------|-----------|
| Sign-in / no access | OIDC; `GET /me` |
| Catalogue (grid/list, filters, search, wardrobe switcher) | `GET /items` (cursor), `GET /categories`, `GET /tags?owner=`, `GET /locations?owner=`, `GET /shared-with-me` |
| Item detail / edit | `GET/PATCH/DELETE /items/{id}`, `POST /photos` + PUT + complete, `POST /photos/{id}/background`, `PATCH/DELETE /photos/{id}`, `GET/POST /items/{id}/analyses`, `POST …/apply` |
| New item (photo slots: Front, Back, Label, any number of Details) | `POST /items` (Idempotency-Key) + photo uploads |
| Locations (tree, filters, archived toggle) | `GET /locations?owner=&kind=&q=&archived=` |
| Location detail (contents, children, QR label, share) | `GET /locations/{id}`, `PATCH/DELETE /locations/{id}`, `POST /locations`, `POST /items/move` |
| Scan | on-device QR (VisionKit) → `GET /locations/by-code/{code}?owner=` |
| Pack (scan/pick location → rapid capture) | `POST /sessions`, upload queue (`POST /items` with `sessionId`, photos), `POST /items/move`, `GET /sessions/{id}`, `POST /sessions/{id}/end` |
| Unpack (pick location → move items out/elsewhere) | `POST /sessions {mode: unpack}`, `GET /locations/{id}`, `POST /items/move`, `POST /sessions/{id}/end` |
| Sharing | `GET/POST/PATCH/DELETE /shares`, `GET /shared-with-me` |
| Settings | `GET /me`, sign-out, upload queue status, cache clear, version |

Web-only (not in the app): `/admin/labels` (printable sheets) and
`/admin/categories`. The location screen can still show and share a single
QR label image.

## Outfits, Immich and suggestions

The additions in [the outfits contract](../outfits/contract.md) are also
available through `WardrobeAPI`. `MeDTO.features` is optional for older
servers. `PhotoDTO.outfitId` and `PhotoKind.outfit` identify outfit uploads.
`OutfitPhotoDTO` represents either an upload or an Immich link; its URLs are
Wardrobe paths. `ImagePipeline.immichThumbnail` and `outfitImmichImage` fetch
those image bytes using the authenticated API, rather than following a
presigned redirect. A missing image returns nil. Request and response types
mirror the contract, including ordered item IDs and explicit null for cleared
notes. Create outfit and suggestion-run calls require an idempotency key.

| API | WardrobeKit |
| --- | --- |
| `GET /outfits`, `GET /outfits/shared-with-me` | `outfits`, `sharedOutfits`; `OutfitQuery`, `OutfitListDTO`, `OutfitSummaryDTO` |
| `POST /outfits`, `GET/PATCH/DELETE /outfits/{id}` | `createOutfit`, `outfit`, `updateOutfit`, `deleteOutfit`; `CreateOutfitRequest`, `UpdateOutfitRequest`, `OutfitDetailDTO` |
| `POST /outfits/{id}/shares`, `DELETE /outfits/{id}/shares/{shareId}` | `createOutfitShare`, `deleteOutfitShare`; `OutfitShareDTO` |
| `GET/PUT/DELETE /immich`, `GET /immich/assets` | `immichStatus`, `connectImmich`, `disconnectImmich`, `immichAssets`; `ImmichStatusDTO`, `ImmichAssetListDTO` |
| `GET /immich/assets/{id}/thumb` | `immichThumbnail` (bytes) |
| `POST /outfits/{id}/immich-assets`, `DELETE /outfits/{id}/immich-assets/{linkId}`, `GET /outfits/{id}/immich-assets/{linkId}/{variant}` | `linkImmichAssets`, `unlinkImmichAsset`, `outfitImmichImage` (bytes); `OutfitPhotoDTO` |
| `GET/POST /suggestion-runs`, `GET /suggestion-runs/{id}` | `suggestionRuns`, `createSuggestionRun`, `suggestionRun`; `SuggestionRunDTO`, `SuggestionRequest` |
| `POST /outfit-suggestions/{id}/dismiss` | `dismissSuggestion`; `OutfitSuggestionDTO` |
| `POST /items/analyses`, `POST /items/analyses/apply-tags` | `queueBulkAnalyses`, `applyBulkTags`; `BulkItemsRequest`, `BulkApplyRequest` (`fields: [BulkApplyField]?`), `BulkAnalysesDTO`, `BulkApplyTagsDTO` |

Outfit photo uploads use `CreatePhotoRequest(outfitId:kind:contentType:size:)`
and the upload queue's `.outfit(id)` target. Existing photo requests continue
to use the item target and presigned URL flow.

Item responses include `nameGenerated` (boolean). Photo analysis automatically fills null names; clients render those names at 60% opacity. Explicit name updates or accepting a name suggestion clear the flag. Missing flags from older servers are treated as false.
