import { describe, expect, it } from "vitest";
import { parseEnv } from "@/lib/env";
import { mcpSettings } from "@/lib/mcp/config";

const base = { DATABASE_URL: "postgresql://x@localhost/x" };
const full = {
	...base,
	MCP_ENABLED: "true",
	MCP_RESOURCE_URL: "https://wardrobe-mcp.example.test/mcp",
	MCP_ISSUER: "https://z.example.test/",
	MCP_AUDIENCE: "111",
	MCP_CLIENT_IDS: "222, 333",
	MCP_INTROSPECTION_CLIENT_ID: "444",
	MCP_INTROSPECTION_CLIENT_SECRET: "fixture-secret",
	MCP_ROLE_ORG_ID: "555",
};

describe("mcpSettings", () => {
	it("is off by default and when not exactly true", () => {
		expect(mcpSettings(parseEnv(base))).toEqual({
			enabled: false,
			problems: [],
		});
		expect(mcpSettings(parseEnv({ ...full, MCP_ENABLED: "yes" })).enabled).toBe(
			false,
		);
	});

	it("builds the settings from a full configuration", () => {
		const result = mcpSettings(
			parseEnv({
				...full,
				MCP_WEB_BASE_URL: "https://wardrobe.example.test",
				MCP_ALLOWED_ORIGINS: "https://claude.ai/, https://chatgpt.com",
				MCP_ROLES_PROJECT_ID: "666",
			}),
		);
		expect(result).toEqual({
			enabled: true,
			settings: {
				resourceUrl: "https://wardrobe-mcp.example.test/mcp",
				resourceHost: "wardrobe-mcp.example.test",
				resourceMetadataUrl:
					"https://wardrobe-mcp.example.test/.well-known/oauth-protected-resource/mcp",
				issuer: "https://z.example.test",
				audience: "111",
				clientIds: ["222", "333"],
				introspection: { clientId: "444", clientSecret: "fixture-secret" },
				roleOrgId: "555",
				rolesProjectId: "666",
				requiredRole: "wardrobe",
				adminRole: "wardrobe-admin",
				webBaseUrl: "https://wardrobe.example.test",
				allowedOrigins: ["https://claude.ai", "https://chatgpt.com"],
				scopes: [
					"openid",
					"offline_access",
					"urn:zitadel:iam:org:project:id:444:aud",
				],
			},
		});
	});

	it("stays off, naming the variables but not their values, when incomplete", () => {
		const result = mcpSettings(
			parseEnv({
				...full,
				MCP_RESOURCE_URL: "http://wardrobe-mcp.example.test/other",
				MCP_CLIENT_IDS: " , ",
				MCP_INTROSPECTION_CLIENT_SECRET: undefined,
				MCP_ROLE_ORG_ID: "has space",
			}),
		);
		expect(result.enabled).toBe(false);
		const problems = result.enabled ? [] : result.problems.join("\n");
		for (const name of [
			"MCP_RESOURCE_URL",
			"MCP_CLIENT_IDS",
			"MCP_INTROSPECTION_CLIENT_SECRET",
			"MCP_ROLE_ORG_ID",
		]) {
			expect(problems).toContain(name);
		}
		expect(problems).not.toContain("has space");
		expect(problems).not.toContain("fixture");
	});

	it("reads roles from the audience's project by default", () => {
		const result = mcpSettings(parseEnv(full));
		expect(result.enabled && result.settings.rolesProjectId).toBe("111");
	});

	it("never makes the app's environment invalid", () => {
		expect(() =>
			parseEnv({ ...base, MCP_ENABLED: "true", MCP_RESOURCE_URL: "nope" }),
		).not.toThrow();
	});
});
