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
 * - the current role is looked up on every call: the user must be an active
 *   human, and the role keys come from their active grants on the Homestacks
 *   project, so a removed role takes effect while a token is still active.
 *
 * Both take `fetch` so tests run without a Zitadel.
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

const introspection = z.object({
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

export function createIntrospectionVerifier(options: {
	issuer: string;
	clientId: string;
	clientSecret: string;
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
		};
		return verified;
	};
}

const userResponse = z.object({
	user: z.object({
		userId: z.string(),
		state: z.string(),
		human: z.unknown().optional(),
	}),
});

const grantsResponse = z.object({
	result: z
		.array(
			z.object({
				state: z.string().optional(),
				projectId: z.string().optional(),
				roleKeys: z.array(z.string()).optional(),
			}),
		)
		.optional(),
});

const PAGE = 100;
const MAX_PAGES = 10;

export function createZitadelRoleLookup(options: {
	issuer: string;
	/** The Homestacks project whose grants hold the wardrobe roles. */
	projectId: string;
	/** A bearer for the read-only lookup identity. */
	accessToken: () => Promise<string>;
	/** Sent as x-zitadel-orgid when the lookup identity needs it. */
	orgId?: string;
	fetch?: Fetch;
}): RoleLookup {
	const doFetch = options.fetch ?? fetch;
	const base = options.issuer.replace(/\/+$/, "");

	async function call(path: string, init: RequestInit = {}) {
		const headers = new Headers(init.headers);
		headers.set("Authorization", `Bearer ${await options.accessToken()}`);
		headers.set("Accept", "application/json");
		if (options.orgId) headers.set("x-zitadel-orgid", options.orgId);
		try {
			return await doFetch(`${base}${path}`, {
				...init,
				headers,
				signal: AbortSignal.timeout(TIMEOUT_MS),
			});
		} catch {
			throw new AuthServerError("Role lookup failed");
		}
	}

	return async (token) => {
		const user = await call(`/v2/users/${encodeURIComponent(token.subject)}`);
		if (user.status === 404) {
			return [];
		}
		if (!user.ok) {
			throw new AuthServerError(`User lookup returned ${user.status}`);
		}
		const parsedUser = userResponse.safeParse(await user.json());
		if (
			!parsedUser.success ||
			parsedUser.data.user.userId !== token.subject ||
			parsedUser.data.user.state !== "USER_STATE_ACTIVE" ||
			parsedUser.data.user.human === undefined
		) {
			return [];
		}

		const roles = new Set<string>();
		for (let page = 0; page < MAX_PAGES; page++) {
			const response = await call("/management/v1/users/grants/_search", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					query: { offset: page * PAGE, limit: PAGE, asc: true },
					queries: [
						{ userIdQuery: { userId: token.subject } },
						{ projectIdQuery: { projectId: options.projectId } },
					],
				}),
			});
			if (!response.ok) {
				throw new AuthServerError(`Grant search returned ${response.status}`);
			}
			const parsed = grantsResponse.safeParse(await response.json());
			if (!parsed.success) {
				throw new AuthServerError("Unexpected grant search response");
			}
			const result = parsed.data.result ?? [];
			for (const grant of result) {
				if (
					grant.state === "USER_GRANT_STATE_ACTIVE" &&
					(grant.projectId === undefined ||
						grant.projectId === options.projectId)
				) {
					for (const key of grant.roleKeys ?? []) roles.add(key);
				}
			}
			if (result.length < PAGE) break;
		}
		return [...roles];
	};
}
