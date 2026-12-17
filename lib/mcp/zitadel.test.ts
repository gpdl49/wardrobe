import { describe, expect, it, vi } from "vitest";
import { InvalidTokenError, type VerifiedToken } from "@/lib/mcp/auth";
import {
	AuthServerError,
	createIntrospectionVerifier,
	introspectedRoles,
	rolesClaimName,
	rolesFromClaim,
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
	[rolesClaimName("900")]: { wardrobe: { org1: "org1.example.test" } },
	// Another project's roles are never read.
	[rolesClaimName("901")]: { "wardrobe-admin": { org1: "org1.example.test" } },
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
		projectId: "900",
		roleOrgId: "org1",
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
			roles: ["wardrobe"],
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
		["delegated (RFC 8693 act)", { ...active, act: { sub: "agent" } }],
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
			projectId: "900",
			roleOrgId: "org1",
			fetch: (async () => {
				throw new TypeError("fetch failed");
			}) as unknown as typeof fetch,
		});
		await expect(down("t")).rejects.toBeInstanceOf(AuthServerError);
	});
});

describe("rolesFromClaim", () => {
	it("keeps roles granted in the expected organisation", () => {
		expect(
			rolesFromClaim(
				{
					wardrobe: { org1: "org1.example.test" },
					"wardrobe-admin": { other: "other.example.test" },
					user: { org1: "org1.example.test", other: "x" },
				},
				"org1",
			),
		).toEqual(["wardrobe", "user"]);
	});

	it.each([
		["missing", undefined],
		["empty", {}],
		["a list", ["wardrobe"]],
		["a string", "wardrobe"],
		["grants without org maps", { wardrobe: true, user: null }],
		["an org list instead of a map", { wardrobe: ["org1"] }],
	])("denies a claim that is %s", (_, value) => {
		expect(rolesFromClaim(value, "org1")).toEqual([]);
	});
});

describe("introspectedRoles", () => {
	it("reports the roles the verifier read, or none", async () => {
		const token: VerifiedToken = {
			issuer,
			subject: "user-1",
			audience: ["wardrobe-mcp-project"],
			clientId: "client-1",
		};
		expect(await introspectedRoles({ ...token, roles: ["wardrobe"] })).toEqual([
			"wardrobe",
		]);
		expect(await introspectedRoles(token)).toEqual([]);
	});
});
