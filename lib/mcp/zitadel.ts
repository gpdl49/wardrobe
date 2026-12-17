import { z } from "zod";
import {
	InvalidTokenError,
	type RoleLookup,
	type TokenVerifier,
	type VerifiedToken,
} from "@/lib/mcp/auth";

/**
 * Zitadel implementations of the MCP auth hooks, per the shared auth contract
 * (proved against Zitadel v4.19.2):
 *
 * - access tokens are opaque and checked by RFC 7662 introspection with HTTP
 *   Basic as the MCP project's API app (`wardrobe-mcp-api`). An active token
 *   has token_type "Bearer" and a numeric exp; ID and refresh tokens come
 *   back inactive.
 * - the current roles come from the built-in live project roles claim of the
 *   dedicated MCP project (`urn:zitadel:iam:org:project:<id>:roles`) in the
 *   same introspection response. Introspection only sees the introspector's
 *   own project, so the wardrobe and wardrobe-admin grants live on that
 *   project. A deactivated user's token is inactive. No management
 *   credential is involved.
 *
 * The verifier takes `fetch` so tests run without a Zitadel.
 */

type Fetch = typeof fetch;

const TIMEOUT_MS = 5_000;

/** Thrown when Zitadel cannot answer; the request fails with 503. */
export class AuthServerError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "AuthServerError";
	}
}

const introspection = z.looseObject({
	active: z.boolean(),
	iss: z.string().optional(),
	sub: z.string().optional(),
	aud: z.union([z.string(), z.array(z.string())]).optional(),
	client_id: z.string().optional(),
	token_type: z.string().optional(),
	exp: z.number().optional(),
	email: z.string().optional(),
	username: z.string().optional(),
	preferred_username: z.string().optional(),
});

/** RFC 6749 2.3.1: client credentials are form-encoded before Basic. */
const basic = (id: string, secret: string) =>
	`Basic ${Buffer.from(
		`${encodeURIComponent(id)}:${encodeURIComponent(secret)}`,
	).toString("base64")}`;

/** Zitadel's live project roles claim for the introspected token's project. */
export const rolesClaimName = (projectId: string) =>
	`urn:zitadel:iam:org:project:${projectId}:roles`;

/**
 * Pure: role keys from Zitadel's role map
 * (`{"wardrobe": {"<orgId>": "<org domain>"}}`) whose grant names `orgId`.
 * Anything else, including a missing or empty claim, is no roles: the request
 * is then denied.
 */
export function rolesFromClaim(value: unknown, orgId: string): string[] {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		return [];
	}
	return Object.entries(value)
		.filter(
			([key, orgs]) =>
				key !== "" &&
				orgs !== null &&
				typeof orgs === "object" &&
				!Array.isArray(orgs) &&
				Object.hasOwn(orgs, orgId),
		)
		.map(([key]) => key);
}

/** Roles as the introspection response carried them (see rolesClaim). */
export const introspectedRoles: RoleLookup = async (token) => token.roles ?? [];

export function createIntrospectionVerifier(options: {
	issuer: string;
	clientId: string;
	clientSecret: string;
	/** Project whose live roles claim is read. */
	projectId: string;
	/** Organisation the role grants must belong to. */
	roleOrgId: string;
	fetch?: Fetch;
	now?: () => number;
}): TokenVerifier {
	const doFetch = options.fetch ?? fetch;
	const now = options.now ?? Date.now;
	const url = `${options.issuer.replace(/\/+$/, "")}/oauth/v2/introspect`;
	return async (token) => {
		let response: Response;
		try {
			response = await doFetch(url, {
				method: "POST",
				headers: {
					Authorization: basic(options.clientId, options.clientSecret),
					"Content-Type": "application/x-www-form-urlencoded",
					Accept: "application/json",
				},
				body: new URLSearchParams({ token }).toString(),
				signal: AbortSignal.timeout(TIMEOUT_MS),
			});
		} catch {
			throw new AuthServerError("Token introspection failed");
		}
		if (!response.ok) {
			throw new AuthServerError(
				`Token introspection returned ${response.status}`,
			);
		}
		const parsed = introspection.safeParse(await response.json());
		if (!parsed.success) {
			throw new AuthServerError("Unexpected introspection response");
		}
		const claims = parsed.data;
		if (!claims.active) {
			throw new InvalidTokenError("Token is not active");
		}
		// RFC 8693 delegation: a token acting for someone else is not accepted.
		if (claims.act !== undefined) {
			throw new InvalidTokenError("Delegated tokens are not accepted");
		}
		if (claims.token_type !== "Bearer") {
			throw new InvalidTokenError("Not an access token");
		}
		if (claims.exp === undefined || claims.exp * 1000 <= now()) {
			throw new InvalidTokenError("Token has expired");
		}
		if (!claims.iss || !claims.sub) {
			throw new InvalidTokenError("Token has no issuer or subject");
		}
		const verified: VerifiedToken = {
			issuer: claims.iss,
			subject: claims.sub,
			audience:
				claims.aud === undefined
					? []
					: typeof claims.aud === "string"
						? [claims.aud]
						: claims.aud,
			clientId: claims.client_id ?? null,
			email: claims.email ?? null,
			username: claims.preferred_username ?? claims.username ?? null,
			roles: rolesFromClaim(
				claims[rolesClaimName(options.projectId)],
				options.roleOrgId,
			),
		};
		return verified;
	};
}
