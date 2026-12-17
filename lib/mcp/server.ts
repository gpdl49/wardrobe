import { z } from "zod";
import type { Viewer } from "@/lib/auth";
import { formatZodError, toErrorBody } from "@/lib/http/errors";
import {
	bearerChallenge,
	checkRoles,
	checkToken,
	resolveViewer as defaultResolveViewer,
	InvalidTokenError,
	type McpAuthPolicy,
	type McpIdentity,
	type RoleLookup,
	type TokenVerifier,
} from "@/lib/mcp/auth";
import { describeTool, MCP_TOOLS, type McpTool } from "@/lib/mcp/tools";
import { AuthServerError } from "@/lib/mcp/zitadel";

/**
 * A stateless MCP server over Streamable HTTP (docs/mcp.md). Every POST is
 * authenticated on its own and answered with one JSON object; there are no
 * sessions and no SSE streams. It speaks 2026-07-28 (per-request `_meta`,
 * `server/discover`) and the `initialize` handshake of 2025-06-18/2025-11-25.
 *
 * Nothing routes requests here yet: createMcpHandler is wired to an endpoint
 * only once the shared Zitadel auth contract is final.
 */

export const STATELESS_VERSION = "2026-07-28";
export const LEGACY_VERSIONS = ["2025-11-25", "2025-06-18"] as const;
export const SUPPORTED_VERSIONS = [
	STATELESS_VERSION,
	...LEGACY_VERSIONS,
] as const;

const META_VERSION = "io.modelcontextprotocol/protocolVersion";
const SERVER_INFO = "io.modelcontextprotocol/serverInfo";

const ERR = {
	parse: -32700,
	invalidRequest: -32600,
	methodNotFound: -32601,
	invalidParams: -32602,
	internal: -32603,
	headerMismatch: -32020,
	unsupportedVersion: -32022,
} as const;

const INSTRUCTIONS =
	"Read-only access to the signed-in user's wardrobe and the wardrobes, locations and outfits shared with them. Tools default to the user's own wardrobe; list_wardrobes gives the owner ids for shared ones. Results are paged: pass nextCursor back as cursor. Photos are not available.";

export type McpServerConfig = {
	policy: McpAuthPolicy;
	/** Advertised in WWW-Authenticate on 401 and 403. */
	resourceMetadataUrl: string;
	/** Scopes a client requests; advertised in the challenge. */
	scopes?: readonly string[];
	/** Browser origins allowed to call; requests without Origin are allowed. */
	allowedOrigins: readonly string[];
	webBaseUrl?: string;
	serverVersion: string;
};

export type McpDeps = {
	verifyToken: TokenVerifier;
	currentRoles: RoleLookup;
	resolveViewer?: (
		identity: McpIdentity,
		policy: McpAuthPolicy,
	) => Promise<Viewer>;
	tools?: readonly McpTool[];
};

type Id = string | number;

const rpcMessage = z.object({
	jsonrpc: z.literal("2.0"),
	id: z.union([z.string(), z.number().int()]).optional(),
	method: z.string().min(1),
	params: z.record(z.string(), z.unknown()).optional(),
});
type RpcMessage = z.output<typeof rpcMessage>;

const callParams = z.object({
	name: z.string().min(1),
	arguments: z.record(z.string(), z.unknown()).optional(),
});

const json = (body: unknown, status = 200, headers: HeadersInit = {}) =>
	Response.json(body, {
		status,
		headers: { "Cache-Control": "no-store", ...headers },
	});

const rpcError = (
	id: Id | null,
	code: number,
	message: string,
	status = 200,
	data?: unknown,
) =>
	json(
		{
			jsonrpc: "2.0",
			id,
			error: { code, message, ...(data === undefined ? {} : { data }) },
		},
		status,
	);

const rpcResult = (id: Id, result: unknown) =>
	json({ jsonrpc: "2.0", id, result });

/** A tool failure the model can read and act on (not a protocol error). */
function toolError(err: unknown) {
	let body: { error: string; message: string };
	if (err instanceof z.ZodError) {
		body = { error: "invalid_arguments", message: formatZodError(err) };
	} else {
		const { status, body: mapped } = toErrorBody(err);
		if (status >= 500) console.error("MCP tool failed", err);
		body = mapped;
	}
	return {
		content: [{ type: "text", text: JSON.stringify(body) }],
		structuredContent: body,
		isError: true,
	};
}

function bearerToken(request: Request): string | null {
	const header = request.headers.get("authorization");
	const match = header && /^Bearer\s+([^\s]+)\s*$/i.exec(header);
	return match?.[1] ?? null;
}

export function createMcpHandler(config: McpServerConfig, deps: McpDeps) {
	const tools = deps.tools ?? MCP_TOOLS;
	const byName = new Map(tools.map((t) => [t.name, t]));
	const resolveViewer = deps.resolveViewer ?? defaultResolveViewer;
	const serverInfo = { name: "wardrobe", version: config.serverVersion };

	const challenge = (
		status: 401 | 403,
		error?: { error: string; message: string },
	) =>
		json(
			{
				error: status === 401 ? "unauthorized" : "forbidden",
				message: error?.message ?? "Sign in to use Wardrobe",
			},
			status,
			{
				"WWW-Authenticate": bearerChallenge(
					config.resourceMetadataUrl,
					error,
					config.scopes,
				),
			},
		);

	async function authenticate(request: Request): Promise<Viewer | Response> {
		const token = bearerToken(request);
		if (!token) {
			return challenge(401);
		}
		let verified: Awaited<ReturnType<TokenVerifier>>;
		try {
			verified = await deps.verifyToken(token);
		} catch (err) {
			if (err instanceof InvalidTokenError) {
				return challenge(401, { error: "invalid_token", message: err.message });
			}
			throw err;
		}
		const checked = checkToken(verified, config.policy);
		if (!checked.ok) {
			return challenge(checked.status, checked);
		}
		const roles = checkRoles(
			verified,
			await deps.currentRoles(verified),
			config.policy,
		);
		if (!roles.ok) {
			return challenge(roles.status, roles);
		}
		return resolveViewer(roles.identity, config.policy);
	}

	/** Version checks for every request but `initialize`. */
	function checkVersion(
		request: Request,
		message: RpcMessage,
	): Response | null {
		const id = message.id ?? null;
		const header = request.headers.get("mcp-protocol-version");
		if (!header) {
			return rpcError(
				id,
				ERR.headerMismatch,
				"Missing MCP-Protocol-Version header",
				400,
			);
		}
		if (!(SUPPORTED_VERSIONS as readonly string[]).includes(header)) {
			return rpcError(
				id,
				ERR.unsupportedVersion,
				"Unsupported protocol version",
				400,
				{ supported: [...SUPPORTED_VERSIONS], requested: header },
			);
		}
		if (header !== STATELESS_VERSION) {
			return null;
		}
		const meta = message.params?._meta as Record<string, unknown> | undefined;
		const mismatch = (what: string) =>
			rpcError(id, ERR.headerMismatch, `Header mismatch: ${what}`, 400);
		if (meta?.[META_VERSION] !== header) {
			return mismatch("MCP-Protocol-Version does not match _meta");
		}
		if (request.headers.get("mcp-method") !== message.method) {
			return mismatch("Mcp-Method does not match the method");
		}
		if (
			message.method === "tools/call" &&
			request.headers.get("mcp-name") !== message.params?.name
		) {
			return mismatch("Mcp-Name does not match the tool name");
		}
		return null;
	}

	async function callTool(
		viewer: Viewer,
		params: Record<string, unknown> | undefined,
		id: Id,
	): Promise<Response | Record<string, unknown>> {
		const parsed = callParams.safeParse(params ?? {});
		if (!parsed.success) {
			return rpcError(id, ERR.invalidParams, "Invalid tools/call params");
		}
		const tool = byName.get(parsed.data.name);
		if (!tool) {
			return rpcError(
				id,
				ERR.invalidParams,
				`Unknown tool: ${parsed.data.name}`,
			);
		}
		try {
			const input = tool.input.parse(parsed.data.arguments ?? {});
			const result = await tool.run(
				{ viewer, webBaseUrl: config.webBaseUrl },
				input as never,
			);
			return {
				content: [{ type: "text", text: JSON.stringify(result) }],
				structuredContent: result,
				isError: false,
			};
		} catch (err) {
			return toolError(err);
		}
	}

	return async function handle(request: Request): Promise<Response> {
		try {
			return await handleRequest(request);
		} catch (err) {
			if (err instanceof AuthServerError) {
				console.error("MCP auth server unavailable", err.message);
				return json(
					{ error: "service_unavailable", message: "Sign-in check failed" },
					503,
					{ "Retry-After": "5" },
				);
			}
			console.error("MCP request failed", err);
			return rpcError(null, ERR.internal, "Internal error", 500);
		}
	};

	async function handleRequest(request: Request): Promise<Response> {
		if (request.method !== "POST") {
			return json({ error: "method_not_allowed", message: "Use POST" }, 405, {
				Allow: "POST",
			});
		}
		const origin = request.headers.get("origin");
		if (origin && !config.allowedOrigins.includes(origin)) {
			return rpcError(null, ERR.invalidRequest, "Origin not allowed", 403);
		}

		const viewer = await authenticate(request);
		if (viewer instanceof Response) {
			return viewer;
		}

		let raw: unknown;
		try {
			raw = await request.json();
		} catch {
			return rpcError(null, ERR.parse, "Parse error", 400);
		}
		const parsed = rpcMessage.safeParse(raw);
		if (!parsed.success) {
			return rpcError(null, ERR.invalidRequest, "Invalid request", 400);
		}
		const message = parsed.data;
		if (message.id === undefined) {
			// Notifications (initialized, cancelled): nothing to do statelessly.
			return new Response(null, { status: 202 });
		}
		const id = message.id;

		if (message.method === "initialize") {
			const requested = message.params?.protocolVersion;
			const version = (LEGACY_VERSIONS as readonly unknown[]).includes(
				requested,
			)
				? (requested as string)
				: LEGACY_VERSIONS[0];
			return rpcResult(id, {
				protocolVersion: version,
				capabilities: { tools: { listChanged: false } },
				serverInfo,
				instructions: INSTRUCTIONS,
			});
		}

		const versionError = checkVersion(request, message);
		if (versionError) {
			return versionError;
		}
		const stateless =
			request.headers.get("mcp-protocol-version") === STATELESS_VERSION;
		const withMeta = (result: Record<string, unknown>) =>
			stateless
				? {
						resultType: "complete",
						...result,
						_meta: { [SERVER_INFO]: serverInfo },
					}
				: result;

		switch (message.method) {
			case "ping":
				return rpcResult(id, withMeta({}));
			case "server/discover":
				return rpcResult(
					id,
					withMeta({
						supportedVersions: [...SUPPORTED_VERSIONS],
						capabilities: { tools: { listChanged: false } },
						instructions: INSTRUCTIONS,
						ttlMs: 3_600_000,
						cacheScope: "public",
					}),
				);
			case "tools/list":
				return rpcResult(id, withMeta({ tools: tools.map(describeTool) }));
			case "tools/call": {
				const result = await callTool(viewer, message.params, id);
				return result instanceof Response
					? result
					: rpcResult(id, withMeta(result));
			}
			default:
				return rpcError(
					id,
					ERR.methodNotFound,
					`Method not found: ${message.method}`,
					stateless ? 404 : 200,
				);
		}
	}
}
