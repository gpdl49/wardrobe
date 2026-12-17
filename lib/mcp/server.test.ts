import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { Viewer } from "@/lib/auth";
import { notFound } from "@/lib/http/errors";
import {
	InvalidTokenError,
	type McpAuthPolicy,
	type VerifiedToken,
} from "@/lib/mcp/auth";
import { createMcpHandler, STATELESS_VERSION } from "@/lib/mcp/server";
import type { McpToolContext } from "@/lib/mcp/service";
import type { McpTool } from "@/lib/mcp/tools";
import { AuthServerError } from "@/lib/mcp/zitadel";

const policy: McpAuthPolicy = {
	issuer: "https://z.example.test",
	audiences: ["wardrobe-mcp-project", "wardrobe-mcp-api"],
	allowedClientIds: ["claude-client", "codex-client"],
	requiredRole: "wardrobe",
	adminRole: "wardrobe-admin",
};

const good: VerifiedToken = {
	issuer: policy.issuer,
	subject: "sub-1",
	audience: ["wardrobe-mcp-project", "wardrobe-mcp-api"],
	clientId: "claude-client",
};

const viewer: Viewer = {
	id: "00000000-0000-4000-8000-000000000001",
	sub: "sub-1",
	email: null,
	username: "one",
	groups: ["wardrobe"],
	isAdmin: false,
};

const echo: McpTool = {
	name: "echo",
	title: "Echo",
	description: "Echo",
	input: z.object({ text: z.string().max(5) }),
	run: async (ctx: McpToolContext, input: { text: string }) => ({
		text: input.text,
		viewer: ctx.viewer.id,
	}),
} as unknown as McpTool;

const missing: McpTool = {
	...echo,
	name: "missing",
	input: z.object({}),
	run: async () => {
		throw notFound("Item not found");
	},
} as unknown as McpTool;

function setup(
	overrides: {
		tokens?: Record<string, VerifiedToken>;
		roles?: string[];
		verify?: (token: string) => Promise<VerifiedToken>;
	} = {},
) {
	const tokens = overrides.tokens ?? { good };
	const currentRoles = vi.fn(async () => overrides.roles ?? ["wardrobe"]);
	const resolveViewer = vi.fn(async () => viewer);
	const handler = createMcpHandler(
		{
			policy,
			resourceMetadataUrl:
				"https://wardrobe.example.test/.well-known/oauth-protected-resource/mcp",
			allowedOrigins: ["https://claude.ai"],
			serverVersion: "test",
		},
		{
			verifyToken:
				overrides.verify ??
				(async (token) => {
					const found = tokens[token];
					if (!found) throw new InvalidTokenError();
					return found;
				}),
			currentRoles,
			resolveViewer,
			tools: [echo, missing],
		},
	);
	return { handler, currentRoles, resolveViewer };
}

type Rpc = { method: string; params?: Record<string, unknown>; id?: number };

function post(
	body: Rpc | unknown,
	options: {
		token?: string | null;
		version?: string | null;
		headers?: Record<string, string>;
	} = {},
) {
	const { token = "good", version = "2025-11-25", headers = {} } = options;
	const message = body as Rpc;
	return new Request("https://wardrobe.example.test/mcp", {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Accept: "application/json, text/event-stream",
			...(token ? { Authorization: `Bearer ${token}` } : {}),
			...(version ? { "MCP-Protocol-Version": version } : {}),
			...headers,
		},
		body:
			typeof body === "string"
				? body
				: JSON.stringify({ jsonrpc: "2.0", id: 1, ...message }),
	});
}

/** A 2026-07-28 request: version in _meta and the routing headers. */
function post2026(message: Rpc, extra: Record<string, string> = {}) {
	return post(
		{
			...message,
			params: {
				...message.params,
				_meta: { "io.modelcontextprotocol/protocolVersion": STATELESS_VERSION },
			},
		},
		{
			version: STATELESS_VERSION,
			headers: {
				"Mcp-Method": message.method,
				...(message.method === "tools/call"
					? { "Mcp-Name": String(message.params?.name) }
					: {}),
				...extra,
			},
		},
	);
}

describe("MCP auth boundary", () => {
	it("401s without a bearer and advertises the resource metadata", async () => {
		const { handler } = setup();
		const response = await handler(
			post({ method: "tools/list" }, { token: null }),
		);
		expect(response.status).toBe(401);
		expect(response.headers.get("www-authenticate")).toBe(
			'Bearer resource_metadata="https://wardrobe.example.test/.well-known/oauth-protected-resource/mcp"',
		);
	});

	it("401s an unknown or inactive token with invalid_token", async () => {
		const { handler } = setup();
		const response = await handler(
			post({ method: "tools/list" }, { token: "nope" }),
		);
		expect(response.status).toBe(401);
		expect(response.headers.get("www-authenticate")).toContain(
			'error="invalid_token"',
		);
	});

	it.each([
		["another issuer", { ...good, issuer: "https://evil.example" }],
		["no subject", { ...good, subject: " " }],
		["the wrong audience", { ...good, audience: ["homestacks-project"] }],
		["no audience", { ...good, audience: [] }],
		[
			"the project but not the API app audience",
			{ ...good, audience: ["wardrobe-mcp-project"] },
		],
		[
			"the API app but not the project audience",
			{ ...good, audience: ["wardrobe-mcp-api"] },
		],
		["a client that is not allowed", { ...good, clientId: "foreign" }],
		["no client", { ...good, clientId: null }],
		// Zitadel lets a foreign client request the audience: still refused.
		["the audience but a foreign client", { ...good, clientId: "foreign" }],
	])("401s a token with %s, before looking up roles", async (_, token) => {
		const { handler, currentRoles } = setup({ tokens: { t: token } });
		const response = await handler(
			post({ method: "tools/list" }, { token: "t" }),
		);
		expect(response.status).toBe(401);
		expect(currentRoles).not.toHaveBeenCalled();
	});

	it("403s a valid token whose user no longer holds the role", async () => {
		const { handler, resolveViewer } = setup({ roles: ["wardrobe-admin"] });
		const response = await handler(post({ method: "tools/list" }));
		expect(response.status).toBe(403);
		expect(response.headers.get("www-authenticate")).toContain(
			'error="insufficient_scope"',
		);
		expect(resolveViewer).not.toHaveBeenCalled();
	});

	it("checks the token and role again on every request", async () => {
		const { handler, currentRoles } = setup();
		await handler(post({ method: "tools/list" }));
		await handler(post({ method: "tools/list" }));
		expect(currentRoles).toHaveBeenCalledTimes(2);
	});

	it("503s when the authorization server cannot answer", async () => {
		const { handler } = setup({
			verify: async () => {
				throw new AuthServerError("down");
			},
		});
		const response = await handler(post({ method: "tools/list" }));
		expect(response.status).toBe(503);
	});

	it("403s a disallowed browser origin before authenticating", async () => {
		const { handler, currentRoles } = setup();
		const response = await handler(
			post(
				{ method: "tools/list" },
				{ headers: { Origin: "https://evil.example" } },
			),
		);
		expect(response.status).toBe(403);
		expect(currentRoles).not.toHaveBeenCalled();
		const allowed = await handler(
			post(
				{ method: "tools/list" },
				{ headers: { Origin: "https://claude.ai" } },
			),
		);
		expect(allowed.status).toBe(200);
	});

	it("only accepts POST", async () => {
		const { handler } = setup();
		const response = await handler(
			new Request("https://wardrobe.example.test/mcp", { method: "GET" }),
		);
		expect(response.status).toBe(405);
		expect(response.headers.get("allow")).toBe("POST");
	});
});

describe("MCP protocol", () => {
	it("negotiates initialize for 2025 clients and lists tools", async () => {
		const { handler } = setup();
		const init = await handler(
			post(
				{ method: "initialize", params: { protocolVersion: "2025-06-18" } },
				{ version: null },
			),
		);
		const body = await init.json();
		expect(body.result.protocolVersion).toBe("2025-06-18");
		expect(body.result.capabilities).toEqual({ tools: { listChanged: false } });

		const unknown = await handler(
			post(
				{ method: "initialize", params: { protocolVersion: "1999-01-01" } },
				{ version: null },
			),
		);
		expect((await unknown.json()).result.protocolVersion).toBe("2025-11-25");

		const list = await (await handler(post({ method: "tools/list" }))).json();
		expect(list.result.tools.map((t: { name: string }) => t.name)).toEqual([
			"echo",
			"missing",
		]);
		expect(list.result.tools[0].inputSchema.type).toBe("object");
		expect(list.result.tools[0].annotations.readOnlyHint).toBe(true);
	});

	it("accepts notifications with 202", async () => {
		const { handler } = setup();
		const response = await handler(
			post(
				JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
			),
		);
		expect(response.status).toBe(202);
	});

	it("rejects bad JSON, batches and missing or unknown versions", async () => {
		const { handler } = setup();
		expect((await handler(post("{"))).status).toBe(400);
		expect(
			(await handler(post(JSON.stringify([{ jsonrpc: "2.0" }])))).status,
		).toBe(400);
		const missingVersion = await handler(
			post({ method: "tools/list" }, { version: null }),
		);
		expect(missingVersion.status).toBe(400);
		expect((await missingVersion.json()).error.code).toBe(-32020);
		const unsupported = await handler(
			post({ method: "tools/list" }, { version: "1999-01-01" }),
		);
		expect(unsupported.status).toBe(400);
		expect((await unsupported.json()).error).toMatchObject({
			code: -32022,
			data: { requested: "1999-01-01" },
		});
	});

	it("speaks the stateless 2026-07-28 revision", async () => {
		const { handler } = setup();
		const discover = await (
			await handler(post2026({ method: "server/discover", id: 1 }))
		).json();
		expect(discover.result).toMatchObject({
			resultType: "complete",
			supportedVersions: ["2026-07-28", "2025-11-25", "2025-06-18"],
			_meta: { "io.modelcontextprotocol/serverInfo": { name: "wardrobe" } },
		});
		const call = await (
			await handler(
				post2026({
					method: "tools/call",
					params: { name: "echo", arguments: { text: "hi" } },
				}),
			)
		).json();
		expect(call.result).toMatchObject({
			resultType: "complete",
			isError: false,
			structuredContent: { text: "hi", viewer: viewer.id },
		});
		const unknown = await handler(post2026({ method: "resources/list" }));
		expect(unknown.status).toBe(404);
		expect((await unknown.json()).error.code).toBe(-32601);
	});

	it("rejects 2026-07-28 requests whose headers disagree with the body", async () => {
		const { handler } = setup();
		for (const extra of <Record<string, string>[]>[
			{ "Mcp-Method": "tools/list" },
			{ "Mcp-Name": "missing" },
		]) {
			const response = await handler(
				post2026(
					{
						method: "tools/call",
						params: { name: "echo", arguments: { text: "a" } },
					},
					extra,
				),
			);
			expect(response.status).toBe(400);
			expect((await response.json()).error.code).toBe(-32020);
		}
		const noMeta = await handler(
			post(
				{ method: "tools/list" },
				{ version: STATELESS_VERSION, headers: { "Mcp-Method": "tools/list" } },
			),
		);
		expect(noMeta.status).toBe(400);
	});

	it("returns tool and argument failures as tool errors", async () => {
		const { handler } = setup();
		const call = async (params: Record<string, unknown>) =>
			(await (
				await handler(post({ method: "tools/call", params }))
			).json()) as {
				result?: { isError: boolean; structuredContent: unknown };
				error?: { code: number };
			};
		expect((await call({ name: "missing" })).result).toMatchObject({
			isError: true,
			structuredContent: { error: "not_found", message: "Item not found" },
		});
		expect(
			(await call({ name: "echo", arguments: { text: "too long" } })).result,
		).toMatchObject({
			isError: true,
			structuredContent: { error: "invalid_arguments" },
		});
		expect((await call({ name: "nope" })).error?.code).toBe(-32602);
	});
});
