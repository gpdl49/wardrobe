import { describe, expect, it, vi } from "vitest";
import { InvalidTokenError, type VerifiedToken } from "@/lib/mcp/auth";
import {
	AuthServerError,
	createIntrospectionVerifier,
	createZitadelRoleLookup,
} from "@/lib/mcp/zitadel";

const issuer = "https://z.example.test";
const now = Date.parse("2026-12-16T12:00:00Z");
const exp = now / 1000 + 600;

const active = {
	active: true,
	iss: issuer,
	sub: "user-1",
	aud: ["wardrobe-mcp-project", "client-1"],
	client_id: "client-1",
	token_type: "Bearer",
	exp,
	username: "one@example.test",
};

function introspect(body: unknown, status = 200) {
	const fetch = vi.fn(
		async (_url: string | URL | Request, _init?: RequestInit) =>
			Response.json(body, { status }),
	);
	const verify = createIntrospectionVerifier({
		issuer: `${issuer}/`,
		clientId: "wardrobe-mcp-api",
		clientSecret: "s3cret:+",
		fetch: fetch as unknown as typeof globalThis.fetch,
		now: () => now,
	});
	return { verify, fetch };
}

describe("createIntrospectionVerifier", () => {
	it("posts the token with HTTP Basic and maps an active access token", async () => {
		const { verify, fetch } = introspect(active);
		await expect(verify("opaque")).resolves.toEqual({
			issuer,
			subject: "user-1",
			audience: ["wardrobe-mcp-project", "client-1"],
			clientId: "client-1",
			email: null,
			username: "one@example.test",
		});
		const [url, init] = fetch.mock.calls[0] ?? [];
		expect(url).toBe(`${issuer}/oauth/v2/introspect`);
		expect(init?.body).toBe("token=opaque");
		const auth = new Headers(init?.headers).get("authorization") ?? "";
		expect(Buffer.from(auth.replace("Basic ", ""), "base64").toString()).toBe(
			"wardrobe-mcp-api:s3cret%3A%2B",
		);
	});

	it("normalises a single audience string", async () => {
		const { verify } = introspect({ ...active, aud: "wardrobe-mcp-project" });
		expect((await verify("t")).audience).toEqual(["wardrobe-mcp-project"]);
	});

	it.each([
		["inactive (ID and refresh tokens)", { active: false }],
		["not a Bearer access token", { ...active, token_type: "refresh_token" }],
		["missing token_type", { ...active, token_type: undefined }],
		["expired", { ...active, exp: now / 1000 - 1 }],
		["missing exp", { ...active, exp: undefined }],
		["missing subject", { ...active, sub: undefined }],
	])("rejects a token that is %s", async (_, body) => {
		const { verify } = introspect(body);
		await expect(verify("t")).rejects.toBeInstanceOf(InvalidTokenError);
	});

	it("reports an unreachable or failing introspection endpoint", async () => {
		await expect(introspect({}, 500).verify("t")).rejects.toBeInstanceOf(
			AuthServerError,
		);
		await expect(introspect({ nope: 1 }).verify("t")).rejects.toBeInstanceOf(
			AuthServerError,
		);
		const down = createIntrospectionVerifier({
			issuer,
			clientId: "a",
			clientSecret: "b",
			fetch: (async () => {
				throw new TypeError("fetch failed");
			}) as unknown as typeof fetch,
		});
		await expect(down("t")).rejects.toBeInstanceOf(AuthServerError);
	});
});

const token: VerifiedToken = {
	issuer,
	subject: "user-1",
	audience: ["wardrobe-mcp-project"],
	clientId: "client-1",
};

type Route = (body: unknown) => Response;

function roleLookup(routes: { user: Response; grants?: Route[] }) {
	const grantPages = [...(routes.grants ?? [])];
	const bodies: unknown[] = [];
	const fetch = vi.fn(
		async (url: string | URL | Request, init?: RequestInit) => {
			const path = new URL(String(url)).pathname;
			expect(new Headers(init?.headers).get("authorization")).toBe(
				"Bearer lookup-token",
			);
			if (path === "/v2/users/user-1") return routes.user;
			if (path === "/management/v1/users/grants/_search") {
				const body = JSON.parse(String(init?.body));
				bodies.push(body);
				const next = grantPages.shift();
				return next ? next(body) : Response.json({ result: [] });
			}
			return new Response(null, { status: 404 });
		},
	);
	const lookup = createZitadelRoleLookup({
		issuer,
		projectId: "homestacks",
		accessToken: async () => "lookup-token",
		fetch: fetch as unknown as typeof globalThis.fetch,
	});
	return { lookup, bodies };
}

const activeHuman = () =>
	Response.json({
		user: { userId: "user-1", state: "USER_STATE_ACTIVE", human: {} },
	});

describe("createZitadelRoleLookup", () => {
	it("returns role keys from active grants on the project", async () => {
		const { lookup, bodies } = roleLookup({
			user: activeHuman(),
			grants: [
				() =>
					Response.json({
						result: [
							{
								state: "USER_GRANT_STATE_ACTIVE",
								projectId: "homestacks",
								roleKeys: ["wardrobe", "user"],
							},
							{
								state: "USER_GRANT_STATE_INACTIVE",
								projectId: "homestacks",
								roleKeys: ["wardrobe-admin"],
							},
							{
								state: "USER_GRANT_STATE_ACTIVE",
								projectId: "other",
								roleKeys: ["wardrobe-admin"],
							},
						],
					}),
			],
		});
		expect(await lookup(token)).toEqual(["wardrobe", "user"]);
		expect(bodies[0]).toEqual({
			query: { offset: 0, limit: 100, asc: true },
			queries: [
				{ userIdQuery: { userId: "user-1" } },
				{ projectIdQuery: { projectId: "homestacks" } },
			],
		});
	});

	it("pages through grants", async () => {
		const full = Array.from({ length: 100 }, () => ({
			state: "USER_GRANT_STATE_ACTIVE",
			projectId: "homestacks",
			roleKeys: ["user"],
		}));
		const { lookup, bodies } = roleLookup({
			user: activeHuman(),
			grants: [
				() => Response.json({ result: full }),
				() =>
					Response.json({
						result: [
							{ state: "USER_GRANT_STATE_ACTIVE", roleKeys: ["wardrobe"] },
						],
					}),
			],
		});
		expect(await lookup(token)).toEqual(["user", "wardrobe"]);
		expect(
			bodies.map((b) => (b as { query: { offset: number } }).query.offset),
		).toEqual([0, 100]);
	});

	it.each([
		["missing", new Response(null, { status: 404 })],
		[
			"deactivated",
			Response.json({
				user: { userId: "user-1", state: "USER_STATE_INACTIVE", human: {} },
			}),
		],
		[
			"a machine user",
			Response.json({
				user: { userId: "user-1", state: "USER_STATE_ACTIVE", machine: {} },
			}),
		],
	])("grants nothing to a user who is %s", async (_, user) => {
		const { lookup, bodies } = roleLookup({ user });
		expect(await lookup(token)).toEqual([]);
		expect(bodies).toEqual([]);
	});

	it("reports a failing lookup instead of treating it as no role", async () => {
		const { lookup } = roleLookup({
			user: new Response(null, { status: 500 }),
		});
		await expect(lookup(token)).rejects.toBeInstanceOf(AuthServerError);
		const grants = roleLookup({
			user: activeHuman(),
			grants: [() => new Response(null, { status: 403 })],
		});
		await expect(grants.lookup(token)).rejects.toBeInstanceOf(AuthServerError);
	});
});
