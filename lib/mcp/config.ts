import { z } from "zod";
import type { Env } from "@/lib/env";

/**
 * MCP pilot settings from the environment (docs/mcp.md, "Configuration").
 * The pilot is off unless MCP_ENABLED is "true" and every required value is
 * valid. Problems are reported by variable name only, never by value.
 */

export type McpSettings = {
	resourceUrl: string;
	/** Host the endpoint answers on (from resourceUrl), lower case. */
	resourceHost: string;
	/** RFC 9728 path-inserted metadata URL for resourceUrl. */
	resourceMetadataUrl: string;
	issuer: string;
	audience: string;
	clientIds: string[];
	introspection: { clientId: string; clientSecret: string };
	/**
	 * Zitadel organisation whose grants count: a role in the roles claim
	 * counts only if its map names this org.
	 */
	roleOrgId: string;
	/**
	 * Project whose live roles claim (urn:zitadel:iam:org:project:<id>:roles)
	 * holds the user's roles in the introspection response. Default: the
	 * audience (grants on the MCP project itself).
	 */
	rolesProjectId: string;
	requiredRole: string;
	adminRole: string;
	webBaseUrl?: string;
	allowedOrigins: string[];
	/**
	 * Scopes a client requests: openid, offline_access, and the Zitadel scope
	 * that adds the introspecting API app's client id to the audience.
	 */
	scopes: string[];
};

export type McpSettingsResult =
	| { enabled: true; settings: McpSettings }
	| { enabled: false; problems: string[] };

const list = z.string().transform((v) =>
	v
		.split(",")
		.map((s) => s.trim())
		.filter(Boolean),
);

const httpsUrl = z.url({ protocol: /^https$/ });
const token = z.string().trim().min(1).regex(/^\S+$/);

const schema = z.object({
	MCP_RESOURCE_URL: httpsUrl.refine((v) => {
		const url = new URL(v);
		return !url.search && !url.hash && url.pathname === "/mcp";
	}, "must be https://<host>/mcp"),
	MCP_ISSUER: httpsUrl.transform((v) => v.replace(/\/+$/, "")),
	MCP_AUDIENCE: token,
	MCP_CLIENT_IDS: list.pipe(z.array(token).min(1)),
	MCP_INTROSPECTION_CLIENT_ID: token,
	MCP_INTROSPECTION_CLIENT_SECRET: z.string().min(1),
	MCP_ROLES_PROJECT_ID: token.optional(),
	MCP_ROLE_ORG_ID: token,
	MCP_WEB_BASE_URL: httpsUrl.optional(),
	MCP_ALLOWED_ORIGINS: list
		.pipe(z.array(z.url({ protocol: /^https?$/ })))
		.optional(),
});

/** Pure: the pilot settings, or why the pilot is off. */
export function mcpSettings(e: Env): McpSettingsResult {
	if (e.MCP_ENABLED !== "true") {
		return { enabled: false, problems: [] };
	}
	const parsed = schema.safeParse(e);
	if (!parsed.success) {
		return {
			enabled: false,
			problems: [
				...new Set(
					parsed.error.issues.map(
						(issue) => `${issue.path.join(".")}: ${issue.message}`,
					),
				),
			],
		};
	}
	const v = parsed.data;
	const resource = new URL(v.MCP_RESOURCE_URL);
	return {
		enabled: true,
		settings: {
			resourceUrl: resource.toString(),
			resourceHost: resource.host.toLowerCase(),
			resourceMetadataUrl: new URL(
				`/.well-known/oauth-protected-resource${resource.pathname}`,
				resource,
			).toString(),
			issuer: v.MCP_ISSUER,
			audience: v.MCP_AUDIENCE,
			clientIds: v.MCP_CLIENT_IDS,
			introspection: {
				clientId: v.MCP_INTROSPECTION_CLIENT_ID,
				clientSecret: v.MCP_INTROSPECTION_CLIENT_SECRET,
			},
			roleOrgId: v.MCP_ROLE_ORG_ID,
			rolesProjectId: v.MCP_ROLES_PROJECT_ID ?? v.MCP_AUDIENCE,
			requiredRole: e.REQUIRED_GROUP,
			adminRole: e.ADMIN_GROUP,
			...(v.MCP_WEB_BASE_URL ? { webBaseUrl: v.MCP_WEB_BASE_URL } : {}),
			scopes: [
				"openid",
				"offline_access",
				`urn:zitadel:iam:org:project:id:${v.MCP_INTROSPECTION_CLIENT_ID}:aud`,
			],
			allowedOrigins: (v.MCP_ALLOWED_ORIGINS ?? []).map(
				(origin) => new URL(origin).origin,
			),
		},
	};
}
