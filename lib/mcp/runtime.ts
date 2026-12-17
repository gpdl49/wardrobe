import { env } from "@/lib/env";
import { protectedResourceMetadata } from "@/lib/mcp/auth";
import { type McpSettings, mcpSettings } from "@/lib/mcp/config";
import { createMcpHandler } from "@/lib/mcp/server";
import {
	createIntrospectionVerifier,
	introspectedRoles,
} from "@/lib/mcp/zitadel";
import packageJson from "@/package.json";

/**
 * The MCP pilot as the routes use it, built once from the environment.
 * Null while the pilot is off: the routes then answer 404 as if they did not
 * exist. Requests must arrive on the resource's own host (through the native
 * gateway), so the browser proxy on the app host never reaches the endpoint.
 */

export type McpRuntime = {
	settings: McpSettings;
	handle: (request: Request) => Promise<Response>;
	metadata: ReturnType<typeof protectedResourceMetadata>;
};

let cached: { runtime: McpRuntime | null } | undefined;

export function buildMcpRuntime(
	settings: McpSettings,
	fetchImpl: typeof fetch = fetch,
): McpRuntime {
	const handle = createMcpHandler(
		{
			policy: {
				issuer: settings.issuer,
				audiences: [settings.audience, settings.introspection.clientId],
				allowedClientIds: settings.clientIds,
				requiredRole: settings.requiredRole,
				adminRole: settings.adminRole,
			},
			resourceMetadataUrl: settings.resourceMetadataUrl,
			scopes: settings.scopes,
			allowedOrigins: settings.allowedOrigins,
			webBaseUrl: settings.webBaseUrl,
			serverVersion: packageJson.version,
		},
		{
			verifyToken: createIntrospectionVerifier({
				issuer: settings.issuer,
				clientId: settings.introspection.clientId,
				clientSecret: settings.introspection.clientSecret,
				projectId: settings.rolesProjectId,
				roleOrgId: settings.roleOrgId,
				fetch: fetchImpl,
			}),
			currentRoles: introspectedRoles,
		},
	);
	return {
		settings,
		handle,
		metadata: protectedResourceMetadata({
			resource: settings.resourceUrl,
			issuer: settings.issuer,
			scopes: settings.scopes,
		}),
	};
}

/** The pilot, or null when it is off. Problems are logged once, by name. */
export function mcpRuntime(): McpRuntime | null {
	if (!cached) {
		const result = mcpSettings(env());
		if (!result.enabled && result.problems.length > 0) {
			console.error(`MCP pilot is off; fix: ${result.problems.join("; ")}`);
		}
		cached = {
			runtime: result.enabled ? buildMcpRuntime(result.settings) : null,
		};
	}
	return cached.runtime;
}

/** Tests only: forget the cached runtime after changing the environment. */
export function resetMcpRuntime(): void {
	cached = undefined;
}

/** Whether a request came in on the resource's host. */
export function onResourceHost(request: Request, settings: McpSettings) {
	return request.headers.get("host")?.toLowerCase() === settings.resourceHost;
}

export const notFound = () =>
	Response.json(
		{ error: "not_found", message: "Not found" },
		{ status: 404, headers: { "Cache-Control": "no-store" } },
	);
