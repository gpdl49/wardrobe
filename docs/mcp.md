# Wardrobe MCP server (pilot)

A first-party, read-only [MCP](https://modelcontextprotocol.io) server so an
assistant can answer "where is my navy coat?" or "what's in bag B-07?" for
the signed-in person. Code: [`lib/mcp/`](../lib/mcp/).

**Status: not routed.** `createMcpHandler` is built and tested, but no app
route, environment variable or deployment uses it yet. It goes live only
after the launch gate below.

## Tools

All tools are read-only (`readOnlyHint`). They default to the caller's own
wardrobe and take `owner` (a user id from `list_wardrobes`) for a shared one.

| Tool | Returns |
| --- | --- |
| `list_wardrobes` | Your wardrobe and those shared with you: whole wardrobe, single locations, or a count of single outfits |
| `search_items` | Items by text, location (id or code), category, tag, season, status or colour, with each item's location |
| `get_item` | One item, its notes, and the readable location path (outermost first) |
| `list_locations` | Locations with item counts; archived ones only with `includeArchived` |
| `get_location` | One location by id or code: readable path, children, first page of items |
| `search_outfits` | Saved outfits by text, tag, season or item |
| `get_outfit` | One outfit with its items in order and where each is stored |

Results are compact: ids, names, the fields a model needs, and
`links.web` (absolute when `webBaseUrl` is set). **No media:** photos,
cover images, Immich assets and analyses are left out.

Paging: `limit` is 1–25 for items and outfits (default 10) and 1–50 for
locations (default 25). Pass `nextCursor` back as `cursor`. `get_location`
shows up to 25 items and 50 children; for more items, call `search_items` with
`location` set to its id.

## Access

The tools call the same services as the HTTP API (`lib/items`,
`lib/locations`, `lib/outfits`, `lib/shares`), so `lib/access` decides
everything, on every call:

- Something you can't read is `not_found`, whether it exists or not.
- A location share covers that location, what's nested in it and the items
  in them. The location path stops at the shared location, so the place it's
  kept isn't disclosed.
- A whole-wardrobe share covers the owner's outfits. An outfit share shows
  that outfit, but its items show `readable: false` and no location.
- Revoking a share takes effect on the next call, even with a token that's
  still active.

Tool failures return as tool results with `isError: true` and
`{error, message}`, like the HTTP API's errors.

## Transport

Streamable HTTP, stateless: every `POST` is authenticated on its own and
gets one JSON response. There are no sessions and no SSE, and `GET` returns
405. The server supports:

- `2026-07-28`: `server/discover`, with the version in `_meta` matching the
  `MCP-Protocol-Version` header, and `Mcp-Method` and `Mcp-Name` matching the
  body. A mismatch is a 400 with error `-32020`.
- `2025-11-25` and `2025-06-18`: the `initialize` handshake, then the
  `MCP-Protocol-Version` header on every request.

Any other version gets a 400 with error `-32022`. A browser `Origin` that
isn't in `allowedOrigins` gets a 403.

## Authentication

This follows the shared auth contract proved against Zitadel v4.19.2 (see the
Homestacks MCP auth design). Each person signs in with the authorization code
flow and S256 PKCE through a pre-registered public client. The access token
is opaque. The shared BB gateway credential can't carry a human identity, so
clients connect directly.

On every request:

1. **Introspection** (`createIntrospectionVerifier`, RFC 7662) uses HTTP
   Basic as the MCP project's API app (`wardrobe-mcp-api`). The token must be
   `active`, have `token_type` `Bearer`, and have a future `exp`. ID and
   refresh tokens come back inactive.
2. **Token policy** (`checkToken`): the fixed issuer, a subject, the exact
   Wardrobe MCP project audience, **and** a `client_id` on the allowlist.
   Both the audience and the client ID are required: Zitadel ignores the
   `resource` parameter, and a foreign client can request the audience. A
   failure is a 401 with `WWW-Authenticate: Bearer resource_metadata=…,
   error="invalid_token"`. A missing token is a 401 with just
   `resource_metadata`.
3. **Current role** (`createZitadelRoleLookup`): the user must be an active
   human (`GET /v2/users/<sub>`), and the role keys come from active grants
   on the Homestacks project (`POST /management/v1/users/grants/_search`,
   paged). Without `wardrobe`, the request gets a 403
   `insufficient_scope`. If Zitadel can't answer, the request gets a 503;
   it never falls back to "no role".
4. **User**: `users.sub` is the subject, the same one oauth2-proxy gives the
   web app. A first-time user gets a row. An existing row isn't overwritten
   from token claims.

`protectedResourceMetadata()` builds the RFC 9728 document for
`/.well-known/oauth-protected-resource`.

## Launch gate (before any route or deployment)

- Homestacks GitOps creates the Wardrobe MCP project, `wardrobe-mcp-api`,
  and the public client IDs.
- A least-privilege read identity is proved for the role lookup. The proof
  used a disposable IAM_OWNER.
- Compatibility with the selected product clients is checked in a browser.
- `docs/wardrobe.md` in gpdl49/homestacks gets the MCP endpoint, its
  environment variables and the metadata URL (contract first).
- Then: an `app/mcp` route, the well-known metadata route, environment
  parsing in `lib/env`, and the Homestacks ingress. None of these exist yet.
