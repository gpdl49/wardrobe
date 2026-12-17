import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GET as metadata } from "@/app/.well-known/oauth-protected-resource/mcp/route";
import { DELETE as deleteShare } from "@/app/api/shares/[id]/route";
import { POST as createShare } from "@/app/api/shares/route";
import { POST as mcp } from "@/app/mcp/route";
import { resetEnvCache } from "@/lib/env";
import { resetMcpRuntime } from "@/lib/mcp/runtime";
import { describeWithDb, resetDb } from "@/test/helpers/db";
import { makeItem, makeLocation } from "@/test/helpers/fixtures";
import { apiRequest, json, routeParams, TEST_USER } from "@/test/helpers/http";
import { OTHER_USER, userId } from "@/test/helpers/users";

/**
 * The pilot as deployed: routes, environment, Zitadel adapters (against a
 * stubbed Zitadel over fetch) and the app's own share API, with the token
 * left active while access changes.
 */

const ISSUER = "https://z.example.test";
const HOST = "wardrobe-mcp.example.test";
const ENV = {
	MCP_ENABLED: "true",
	MCP_RESOURCE_URL: `https://${HOST}/mcp`,
	MCP_ISSUER: ISSUER,
	MCP_AUDIENCE: "900",
	MCP_CLIENT_IDS: "901",
	MCP_INTROSPECTION_CLIENT_ID: "902",
	MCP_INTROSPECTION_CLIENT_SECRET: "fixture-introspection-secret",
	MCP_ROLES_PROJECT_ID: "382791829931688161",
	MCP_ROLE_ORG_ID: "382757101732167899",
	MCP_WEB_BASE_URL: "https://wardrobe.example.test",
};

/** Opaque token -> Zitadel subject; roles per subject, changed mid-test. */
const tokens: Record<string, { sub: string; aud?: string; client?: string }> = {
	bob: { sub: OTHER_USER.sub },
	alice: { sub: TEST_USER.sub },
	foreign: { sub: OTHER_USER.sub, client: "777" },
	projectOnly: { sub: OTHER_USER.sub, aud: "900" },
};
let roles: Record<string, string[]>;
let zitadelCalls: string[];

const zitadel = vi.fn(
	async (input: string | URL | Request, init?: RequestInit) => {
		const url = new URL(String(input));
		const auth = new Headers(init?.headers).get("authorization") ?? "";
		zitadelCalls.push(url.pathname);
		if (url.pathname === "/oauth/v2/introspect") {
			expect(auth).toBe(
				`Basic ${Buffer.from("902:fixture-introspection-secret").toString("base64")}`,
			);
			const token = new URLSearchParams(String(init?.body)).get("token") ?? "";
			const found = tokens[token];
			if (!found) return Response.json({ active: false });
			return Response.json({
				active: true,
				iss: ISSUER,
				sub: found.sub,
				aud: found.aud ? [found.aud] : ["900", "902"],
				client_id: found.client ?? "901",
				token_type: "Bearer",
				exp: Math.floor(Date.now() / 1000) + 600,
				// The live project roles claim, computed at introspection.
				"urn:zitadel:iam:org:project:382791829931688161:roles":
					Object.fromEntries(
						(roles[found.sub] ?? []).map((key) => [
							key,
							{ "382757101732167899": "homestacks.example.test" },
						]),
					),
			});
		}
		return new Response(null, { status: 404 });
	},
);

function mcpRequest(
	token: string | null,
	method: string,
	params: Record<string, unknown> = {},
	host = HOST,
) {
	return new Request(`https://${host}/mcp`, {
		method: "POST",
		headers: {
			Host: host,
			"Content-Type": "application/json",
			Accept: "application/json, text/event-stream",
			"MCP-Protocol-Version": "2025-11-25",
			...(token ? { Authorization: `Bearer ${token}` } : {}),
		},
		body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
	});
}

async function tool(token: string, name: string, args = {}) {
	const response = await mcp(
		mcpRequest(token, "tools/call", { name, arguments: args }),
	);
	expect(response.status).toBe(200);
	return (
		(await response.json()) as {
			result: { isError: boolean; structuredContent: Record<string, unknown> };
		}
	).result;
}

function setEnv(values: Record<string, string | undefined>) {
	for (const [key, value] of Object.entries(values)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	resetEnvCache();
	resetMcpRuntime();
}

describeWithDb("MCP pilot routes", () => {
	beforeEach(async () => {
		await resetDb();
		roles = { [TEST_USER.sub]: ["wardrobe"], [OTHER_USER.sub]: ["wardrobe"] };
		zitadelCalls = [];
		vi.stubGlobal("fetch", zitadel);
		setEnv(ENV);
	});
	afterEach(() => {
		vi.unstubAllGlobals();
		setEnv(Object.fromEntries(Object.keys(ENV).map((k) => [k, undefined])));
	});

	it("does not exist while the pilot is off or misconfigured", async () => {
		for (const values of [
			{ MCP_ENABLED: undefined },
			{ MCP_ENABLED: "false" },
			{ MCP_ROLE_ORG_ID: undefined },
		]) {
			setEnv({ ...ENV, ...values });
			const error = vi.spyOn(console, "error").mockImplementation(() => {});
			expect((await mcp(mcpRequest("alice", "tools/list"))).status).toBe(404);
			expect(
				(
					await metadata(
						new Request(
							`https://${HOST}/.well-known/oauth-protected-resource/mcp`,
							{ headers: { Host: HOST } },
						),
					)
				).status,
			).toBe(404);
			for (const [message] of error.mock.calls) {
				expect(String(message)).not.toContain("fixture");
			}
			error.mockRestore();
		}
		expect(zitadelCalls).toEqual([]);
	});

	it("is reachable only on the MCP host", async () => {
		const response = await mcp(
			mcpRequest("alice", "tools/list", {}, "wardrobe.example.test"),
		);
		expect(response.status).toBe(404);
		expect(zitadelCalls).toEqual([]);
	});

	it("publishes protected resource metadata and challenges without a token", async () => {
		const response = await metadata(
			new Request(`https://${HOST}/.well-known/oauth-protected-resource/mcp`, {
				headers: { Host: HOST },
			}),
		);
		expect(await response.json()).toEqual({
			resource: `https://${HOST}/mcp`,
			authorization_servers: [ISSUER],
			bearer_methods_supported: ["header"],
			scopes_supported: [
				"openid",
				"offline_access",
				"urn:zitadel:iam:org:project:id:902:aud",
			],
			resource_name: "Wardrobe",
		});
		const challenge = await mcp(mcpRequest(null, "tools/list"));
		expect(challenge.status).toBe(401);
		expect(challenge.headers.get("www-authenticate")).toBe(
			`Bearer resource_metadata="https://${HOST}/.well-known/oauth-protected-resource/mcp", scope="openid offline_access urn:zitadel:iam:org:project:id:902:aud"`,
		);
		expect((await mcp(mcpRequest("unknown", "tools/list"))).status).toBe(401);
		expect((await mcp(mcpRequest("foreign", "tools/list"))).status).toBe(401);
		expect((await mcp(mcpRequest("projectOnly", "tools/list"))).status).toBe(
			401,
		);
	});

	it("follows shares made and revoked through the app's own API", async () => {
		const aliceId = await userId(TEST_USER);
		await userId(OTHER_USER);
		const bag = await makeLocation({ ownerId: aliceId, code: "B-7" });
		const coat = await makeItem({
			ownerId: aliceId,
			name: "Navy coat",
			locationId: bag.id,
		});

		const before = await tool("bob", "get_item", { itemId: coat.id });
		expect(before.structuredContent.error).toBe("not_found");

		const created = await createShare(
			apiRequest("/api/shares", {
				method: "POST",
				body: { grantee: OTHER_USER.email, access: "view", locationId: bag.id },
			}),
			{},
		);
		expect(created.status).toBe(201);
		const { id: shareId } = await json<{ id: string }>(created);

		const shared = await tool("bob", "get_item", { itemId: coat.id });
		expect(shared.isError).toBe(false);
		expect(shared.structuredContent).toMatchObject({
			item: {
				id: coat.id,
				access: "view",
				links: { web: `https://wardrobe.example.test/items/${coat.id}` },
			},
		});

		const revoked = await deleteShare(
			apiRequest(`/api/shares/${shareId}`, { method: "DELETE" }),
			routeParams({ id: shareId }),
		);
		expect(revoked.status).toBe(204);
		// Same, still-active token.
		const after = await tool("bob", "get_item", { itemId: coat.id });
		expect(after.structuredContent.error).toBe("not_found");
		const search = await tool("bob", "search_items", { owner: aliceId });
		expect(search.structuredContent.items).toEqual([]);
	});

	it("applies a role removal on the next call", async () => {
		expect((await mcp(mcpRequest("alice", "tools/list"))).status).toBe(200);
		roles[TEST_USER.sub] = ["user"];
		const denied = await mcp(mcpRequest("alice", "tools/list"));
		expect(denied.status).toBe(403);
		expect(
			zitadelCalls.filter((p) => p === "/oauth/v2/introspect"),
		).toHaveLength(2);
	});
});
