import type { Viewer } from "@/lib/auth";
import { db } from "@/lib/db";

/**
 * MCP authentication (docs/mcp.md). The MCP endpoint is an OAuth protected
 * resource: each human signs in with the authorization code flow and S256
 * PKCE through a pre-registered public client, and sends the access token as
 * a bearer on every request.
 *
 * Token verification (introspection) and the current-role lookup are
 * injected (lib/mcp/zitadel.ts has the Zitadel ones), so the tools and the
 * server boundary are tested with fake identities. This module applies the
 * app policy to what they report, on every request.
 */

/**
 * What the authorization server says about an active access token (RFC 7662
 * introspection: Zitadel access tokens are opaque).
 */
export type VerifiedToken = {
	issuer: string;
	subject: string;
	/** `aud`, normalised to a list. */
	audience: readonly string[];
	/** The OAuth client the token was issued to. */
	clientId: string | null;
	email?: string | null;
	username?: string | null;
	/** Current roles, when the verifier reports them (lib/mcp/zitadel). */
	roles?: readonly string[];
};

/** Throw this from a verifier for a missing, malformed or expired token. */
export class InvalidTokenError extends Error {
	constructor(message = "Invalid access token") {
		super(message);
		this.name = "InvalidTokenError";
	}
}

export type TokenVerifier = (token: string) => Promise<VerifiedToken>;

/**
 * The project roles the subject holds right now. Called on every request, so
 * a removed role takes effect while an issued token is still active.
 */
export type RoleLookup = (token: VerifiedToken) => Promise<readonly string[]>;

export type McpAuthPolicy = {
	issuer: string;
	/**
	 * Audiences the token must ALL carry: the dedicated MCP project and the
	 * introspecting API app's client id.
	 */
	audiences: readonly string[];
	/** Pre-registered public clients allowed to call the MCP endpoint. */
	allowedClientIds: readonly string[];
	/** Role needed for any call (the web app's REQUIRED_GROUP). */
	requiredRole: string;
	adminRole: string;
};

export type McpIdentity = {
	issuer: string;
	subject: string;
	email: string | null;
	username: string | null;
	roles: readonly string[];
};

export type PolicyDenial = {
	ok: false;
	status: 401 | 403;
	error: string;
	message: string;
};

/**
 * Pure: whether a verified token was issued for this app. It must carry every
 * required audience AND come from an allowed client: Zitadel ignores the RFC
 * 8707 resource parameter, and a foreign client can obtain the audiences by
 * asking for them, so neither check is enough alone.
 */
export function checkToken(
	token: VerifiedToken,
	policy: McpAuthPolicy,
): { ok: true } | PolicyDenial {
	const invalid = (message: string): PolicyDenial => ({
		ok: false,
		status: 401,
		error: "invalid_token",
		message,
	});
	if (token.issuer !== policy.issuer) {
		return invalid("Token is from another issuer");
	}
	if (!token.subject.trim()) {
		return invalid("Token has no subject");
	}
	if (
		policy.audiences.length === 0 ||
		!policy.audiences.every((aud) => token.audience.includes(aud))
	) {
		return invalid("Token is not for this resource");
	}
	if (!token.clientId || !policy.allowedClientIds.includes(token.clientId)) {
		return invalid("Token was issued to a client that is not allowed");
	}
	return { ok: true };
}

/** Pure: the identity for a checked token, if its subject holds the role now. */
export function checkRoles(
	token: VerifiedToken,
	roles: readonly string[],
	policy: McpAuthPolicy,
): { ok: true; identity: McpIdentity } | PolicyDenial {
	if (!roles.includes(policy.requiredRole)) {
		return {
			ok: false,
			status: 403,
			error: "insufficient_scope",
			message: `Requires the ${policy.requiredRole} role`,
		};
	}
	return {
		ok: true,
		identity: {
			issuer: token.issuer,
			subject: token.subject,
			email: token.email ?? null,
			username: token.username ?? null,
			roles,
		},
	};
}

/**
 * The user row for a verified identity. users.sub holds the subject from the
 * one configured issuer (the policy pins it), the same one oauth2-proxy
 * reports for the web app. A first-time user gets a row like on web sign-in;
 * an existing row is left as it is, since access tokens may omit the profile
 * claims the web sign-in keeps up to date.
 */
export async function resolveViewer(
	identity: McpIdentity,
	policy: McpAuthPolicy,
): Promise<Viewer> {
	const sub = identity.subject;
	const existing = await db().user.findUnique({
		where: { sub },
		select: { id: true, email: true, username: true },
	});
	const row =
		existing ??
		(await db().user.upsert({
			where: { sub },
			create: { sub, email: identity.email, username: identity.username },
			update: {},
			select: { id: true, email: true, username: true },
		}));
	return {
		id: row.id,
		sub,
		email: row.email,
		username: row.username,
		groups: [...identity.roles],
		isAdmin: identity.roles.includes(policy.adminRole),
	};
}

/** RFC 9728 protected resource metadata for the MCP endpoint. */
export function protectedResourceMetadata(config: {
	resource: string;
	issuer: string;
	scopes?: readonly string[];
}) {
	return {
		resource: config.resource,
		authorization_servers: [config.issuer],
		bearer_methods_supported: ["header"],
		...(config.scopes ? { scopes_supported: [...config.scopes] } : {}),
		resource_name: "Wardrobe",
	};
}

/** RFC 6750 / RFC 9728 challenge for a 401 or 403. */
export function bearerChallenge(
	resourceMetadataUrl: string,
	error?: { error: string; message: string },
	scopes: readonly string[] = [],
): string {
	const quote = (v: string) => `"${v.replace(/["\\]/g, "")}"`;
	const params = [`resource_metadata=${quote(resourceMetadataUrl)}`];
	if (scopes.length > 0) {
		params.push(`scope=${quote(scopes.join(" "))}`);
	}
	if (error) {
		params.push(
			`error=${quote(error.error)}`,
			`error_description=${quote(error.message)}`,
		);
	}
	return `Bearer ${params.join(", ")}`;
}
