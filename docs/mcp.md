# Wardrobe MCP server (pilot)

A first-party, read-only [MCP](https://modelcontextprotocol.io) server so an
assistant can answer "where is my navy coat?" or "what's in bag B-07?" for
the signed-in person. Code: [`lib/mcp/`](../lib/mcp/), routes
[`app/mcp`](../app/mcp/route.ts) and
[`app/.well-known/oauth-protected-resource/mcp`](../app/.well-known/oauth-protected-resource/mcp/route.ts),
forwarder [`services/native-gateway/mcp.go`](../services/native-gateway/mcp.go).

**Status: off by default.** Both routes return 404 and the gateway forwards
nothing until `MCP_ENABLED=true`, every required setting is valid, and
`WARDROBE_MCP_HOST` is set on the gateway. Activation is a Homestacks
change, gated on the items under "Launch gate".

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

Canonical resource: `https://wardrobe-mcp.vidur.xyz/mcp`. Its own hostname
goes to the Wardrobe native gateway, which forwards only two exact paths to
the app on `127.0.0.1:3000`:

- `POST|GET|DELETE /mcp`
- `GET /.well-known/oauth-protected-resource/mcp` (RFC 9728, path-inserted;
  there's no root metadata document)

On this host the gateway does no token check (the app introspects), forwards
a single `Authorization: Bearer` plus `Accept`, `Content-Type`, `User-Agent`,
`Origin`, `MCP-Protocol-Version`, `Mcp-Method` and `Mcp-Name`, sets `Host` to
the MCP host, drops cookies and every `X-Forwarded-*` header, strips
`Set-Cookie`, and caps bodies at 1 MiB. Anything else on the MCP host gets a
404. The native API host and `/healthz` are unchanged. The app answers only
when `Host` is the resource's host, so the browser oauth2-proxy on
`wardrobe.vidur.xyz` can't reach the endpoint.

The server is stateless Streamable HTTP: every `POST` is authenticated on its
own and gets one JSON response. There are no sessions and no SSE, and `GET`
returns 405. It supports:

- `2026-07-28`: `server/discover`, with the version in `_meta` matching the
  `MCP-Protocol-Version` header, and `Mcp-Method` and `Mcp-Name` matching the
  body. A mismatch is a 400 with error `-32020`.
- `2025-11-25` and `2025-06-18`: the `initialize` handshake, then the
  `MCP-Protocol-Version` header on every request.

Any other version gets a 400 with error `-32022`. A browser `Origin` that
isn't in `MCP_ALLOWED_ORIGINS` gets a 403.

## Authentication

This follows the shared contract proved against Zitadel v4.19.2 (Homestacks
`docs/mcp-authorization.md`). Each person signs in with the authorization
code flow and S256 PKCE through a pre-registered public client (Codex:
`wardrobe-mcp-codex`), requesting `openid offline_access
urn:zitadel:iam:org:project:id:<MCP_INTROSPECTION_CLIENT_ID>:aud`. The
metadata and every 401/403 challenge advertise these scopes. Access tokens
are opaque.

On every request, with no caching:

1. **Introspection** (`createIntrospectionVerifier`, RFC 7662) uses HTTP
   Basic as the API app in the Homestacks project. The token must be
   `active` (a deactivated user's isn't), have `token_type` `Bearer`, a
   future `exp`, `iss` and `sub`, and no `act` claim (delegated tokens are
   refused). ID and refresh tokens come back inactive.
2. **Token policy** (`checkToken`): the fixed issuer, a subject, **both**
   audiences (the dedicated `wardrobe-mcp` project and the API app's client
   ID), **and** a `client_id` on the allowlist. Zitadel ignores `resource`,
   and a foreign client can request the audiences, so both checks are
   required. A failure is a 401 `invalid_token`.
3. **Current roles** (`introspectedRoles`): the live
   `urn:zitadel:iam:org:project:<MCP_ROLES_PROJECT_ID>:roles` claim from the
   same introspection response, here the existing Homestacks grants. A role
   counts only if its org map names `MCP_ROLE_ORG_ID`. A missing, empty or
   malformed claim means no roles. Without `wardrobe`, the request gets a
   403 `insufficient_scope`, so removing a grant takes effect while a token
   is still active. No management credential is involved.
4. **User**: `users.sub` is the subject, the same one oauth2-proxy gives the
   web app. A first-time user gets a row. An existing row isn't overwritten
   from token claims.

If Zitadel can't answer, the request gets a 503; it never falls back to "no
role". The verifier and role source are injected (`McpDeps`), so the policy
can change without touching the tools.

## Configuration

App container (all server-side; `lib/mcp/config.ts` validates them and turns
the pilot off, logging variable names only, if any is wrong):

| Variable | Value | Source |
| --- | --- | --- |
| `MCP_ENABLED` | `true` | plain |
| `MCP_RESOURCE_URL` | `https://wardrobe-mcp.vidur.xyz/mcp` | plain |
| `MCP_ISSUER` | `https://z.vidur.xyz` | plain |
| `MCP_AUDIENCE` | `wardrobe-mcp` project ID | `wardrobe-mcp-zitadel/project_id` |
| `MCP_CLIENT_IDS` | allowed public client IDs, comma-separated | `wardrobe-mcp-zitadel/oidc_client_id` |
| `MCP_INTROSPECTION_CLIENT_ID` | API app client ID | `wardrobe-mcp-zitadel/introspection_client_id` |
| `MCP_INTROSPECTION_CLIENT_SECRET` | API app secret | `wardrobe-mcp-zitadel/introspection_client_secret` |
| `MCP_ROLES_PROJECT_ID` | `382791829931688161` (Homestacks); default `MCP_AUDIENCE` | plain |
| `MCP_ROLE_ORG_ID` | `382757101732167899` | plain |
| `MCP_WEB_BASE_URL` | `https://wardrobe.vidur.xyz` (optional; result links) | plain |
| `MCP_ALLOWED_ORIGINS` | optional, comma-separated | plain |

Role keys are `REQUIRED_GROUP` (`wardrobe`) and `ADMIN_GROUP`
(`wardrobe-admin`). Native gateway container: `WARDROBE_MCP_HOST=wardrobe-mcp.vidur.xyz`
(it must differ from `WARDROBE_NATIVE_HOST`).

## Launch gate (before activation)

- The Homestacks provisioning PR (MCP project, API app, Codex client,
  `wardrobe-mcp-zitadel` Secret via ESO) is reviewed and applied.
- A Homestacks deployment change sets the env above, then adds an HTTPRoute
  for `wardrobe-mcp.vidur.xyz` (`/mcp` and the metadata path) to the
  gateway's Service port.
- Browser login, code exchange and refresh with the product client against
  the production URL.
- An MCP section is added to `docs/wardrobe.md` in gpdl49/homestacks
  (contract first).
