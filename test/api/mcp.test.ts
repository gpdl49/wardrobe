import { beforeEach, expect, it } from "vitest";
import type { User } from "@/lib/auth";
import { db } from "@/lib/db";
import type { McpAuthPolicy, VerifiedToken } from "@/lib/mcp/auth";
import { createMcpHandler } from "@/lib/mcp/server";
import { deleteOutfitShare } from "@/lib/outfits/service";
import { deleteShare } from "@/lib/shares/service";
import { describeWithDb, resetDb } from "@/test/helpers/db";
import { makeItem, makeLocation } from "@/test/helpers/fixtures";
import { TEST_USER } from "@/test/helpers/http";
import { makeOutfit, shareOutfit } from "@/test/helpers/outfits";
import { OTHER_USER, share, userId } from "@/test/helpers/users";

/**
 * The MCP tools end to end through the server boundary, with real access
 * rules and a fake authorization server: each bearer token maps to a user's
 * subject, and roles come from a map the test changes between calls, as
 * Zitadel would answer while a token is still active.
 */

const policy: McpAuthPolicy = {
	issuer: "https://z.example.test",
	audiences: ["wardrobe-mcp-project", "wardrobe-mcp-api"],
	allowedClientIds: ["mcp-client"],
	requiredRole: "wardrobe",
	adminRole: "wardrobe-admin",
};

const ALICE = TEST_USER;
const BOB = OTHER_USER;
const tokens: Record<string, User> = { alice: ALICE, bob: BOB };
let roles: Record<string, string[]>;

const handler = createMcpHandler(
	{
		policy,
		resourceMetadataUrl: "https://wardrobe.example.test/.well-known/mcp",
		allowedOrigins: [],
		webBaseUrl: "https://wardrobe.example.test",
		serverVersion: "test",
	},
	{
		verifyToken: async (token): Promise<VerifiedToken> => {
			const user = tokens[token];
			if (!user) throw new Error(`unknown test token ${token}`);
			return {
				issuer: policy.issuer,
				subject: user.sub,
				audience: [...policy.audiences],
				clientId: "mcp-client",
				email: user.email,
				username: user.username,
			};
		},
		currentRoles: async (token) => roles[token.subject] ?? [],
	},
);

type ToolResult = {
	isError: boolean;
	structuredContent: Record<string, unknown> & {
		error?: string;
		message?: string;
	};
};

async function call(
	token: string,
	name: string,
	args: Record<string, unknown> = {},
): Promise<ToolResult> {
	const response = await handler(
		new Request("https://wardrobe.example.test/mcp", {
			method: "POST",
			headers: {
				Authorization: `Bearer ${token}`,
				"Content-Type": "application/json",
				"MCP-Protocol-Version": "2025-11-25",
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "tools/call",
				params: { name, arguments: args },
			}),
		}),
	);
	expect(response.status).toBe(200);
	const body = (await response.json()) as { result: ToolResult };
	return body.result;
}

/** The structured result of a call that must succeed. */
async function ok<T = Record<string, unknown>>(
	token: string,
	name: string,
	args: Record<string, unknown> = {},
): Promise<T> {
	const result = await call(token, name, args);
	expect(result.isError, JSON.stringify(result.structuredContent)).toBe(false);
	return result.structuredContent as T;
}

async function expectNotFound(
	token: string,
	name: string,
	args: Record<string, unknown>,
) {
	const result = await call(token, name, args);
	expect(result.isError).toBe(true);
	expect(result.structuredContent.error).toBe("not_found");
}

type Ids = { id: string }[];
const ids = (rows: Ids) => rows.map((r) => r.id).sort();

/** Alice: a closet holding a bag holding a coat, plus an outfit using it. */
async function aliceWardrobe() {
	const aliceId = await userId(ALICE);
	const closet = await makeLocation({
		ownerId: aliceId,
		kind: "closet",
		code: "C-1",
		name: "Hall closet",
	});
	const bag = await makeLocation({
		ownerId: aliceId,
		kind: "bag",
		code: "B-7",
		name: "Winter bag",
		parentId: closet.id,
	});
	const coat = await makeItem({
		ownerId: aliceId,
		name: "Navy coat",
		brand: "Acme",
		locationId: bag.id,
	});
	const scarf = await makeItem({
		ownerId: aliceId,
		name: "Red scarf",
		locationId: closet.id,
	});
	const outfit = await makeOutfit({ ownerId: aliceId, name: "Winter walk" });
	await db().outfitItem.createMany({
		data: [
			{ outfitId: outfit.id, itemId: coat.id, position: 0 },
			{ outfitId: outfit.id, itemId: scarf.id, position: 1 },
		],
	});
	const photo = await db().photo.create({
		data: {
			ownerId: aliceId,
			itemId: coat.id,
			kind: "main",
			status: "ready",
			contentType: "image/jpeg",
			size: 1234,
		},
	});
	await db().item.update({
		where: { id: coat.id },
		data: { coverPhotoId: photo.id },
	});
	return { aliceId, closet, bag, coat, scarf, outfit, photo };
}

describeWithDb("MCP tools", () => {
	beforeEach(async () => {
		await resetDb();
		roles = { [ALICE.sub]: ["wardrobe"], [BOB.sub]: ["wardrobe"] };
	});

	it("shows the owner their wardrobe with storage paths, links and no media", async () => {
		const { aliceId, closet, bag, coat, outfit, photo } = await aliceWardrobe();

		const search = await ok<{ items: Ids }>("alice", "search_items", {
			query: "navy",
		});
		expect(search.items).toEqual([
			expect.objectContaining({
				id: coat.id,
				ownerId: aliceId,
				access: "owner",
				name: "Navy coat",
				location: { id: bag.id, code: "B-7", name: "Winter bag", kind: "bag" },
				links: { web: `https://wardrobe.example.test/items/${coat.id}` },
			}),
		]);

		const { item } = await ok<{
			item: { locationPath: { code: string }[] };
		}>("alice", "get_item", { itemId: coat.id });
		expect(item.locationPath.map((l) => l.code)).toEqual(["C-1", "B-7"]);

		const { location } = await ok<{
			location: { path: Ids; items: Ids; children: Ids };
		}>("alice", "get_location", { code: "c-1" });
		expect(location.path).toEqual([]);
		expect(ids(location.children)).toEqual([bag.id]);
		expect(location.items.map((i) => i.id)).not.toContain(coat.id);

		const got = await ok<{ outfit: { items: { readable: boolean }[] } }>(
			"alice",
			"get_outfit",
			{ outfitId: outfit.id },
		);
		expect(got.outfit.items.map((i) => i.readable)).toEqual([true, true]);

		// Media stays out of every result.
		const everything = JSON.stringify([
			search,
			item,
			location,
			got,
			await ok("alice", "list_locations"),
			await ok("alice", "search_outfits"),
		]);
		expect(everything).not.toContain(photo.id);
		expect(everything).not.toMatch(/photo|\/api\/|immich|thumb/i);
		expect(closet.id).toBeTruthy();
	});

	it("keeps two users' wardrobes apart", async () => {
		const { aliceId, bag, coat, outfit } = await aliceWardrobe();
		const bobId = await userId(BOB);
		const sock = await makeItem({ ownerId: bobId, name: "Navy sock" });

		const bobSearch = await ok<{ items: Ids }>("bob", "search_items", {
			query: "navy",
		});
		expect(ids(bobSearch.items)).toEqual([sock.id]);
		for (const [tool, args, key] of [
			["search_items", { owner: aliceId }, "items"],
			["list_locations", { owner: aliceId }, "locations"],
			["search_outfits", { owner: aliceId }, "outfits"],
		] as const) {
			const result = await ok<Record<string, Ids>>("bob", tool, args);
			expect(result[key], tool).toEqual([]);
		}
		await expectNotFound("bob", "get_item", { itemId: coat.id });
		await expectNotFound("bob", "get_location", { locationId: bag.id });
		await expectNotFound("bob", "get_location", {
			code: "B-7",
			owner: aliceId,
		});
		await expectNotFound("bob", "get_outfit", { outfitId: outfit.id });

		const wardrobes = await ok<{ wardrobes: { owner: { id: string } }[] }>(
			"bob",
			"list_wardrobes",
		);
		expect(wardrobes.wardrobes.map((w) => w.owner.id)).toEqual([bobId]);

		// And the other way round.
		await expectNotFound("alice", "get_item", { itemId: sock.id });
		const aliceSearch = await ok<{ items: Ids }>("alice", "search_items", {
			query: "navy",
		});
		expect(ids(aliceSearch.items)).toEqual([coat.id]);
	});

	it("follows a location share and stops when it is revoked", async () => {
		const { aliceId, bag, coat, outfit } = await aliceWardrobe();
		const grant = await share(ALICE, BOB, "view", bag.id);

		const { item } = await ok<{
			item: { access: string; locationPath: { code: string }[] };
		}>("bob", "get_item", { itemId: coat.id });
		expect(item.access).toBe("view");
		// The closet the bag is in is not shared, so it is not disclosed.
		expect(item.locationPath.map((l) => l.code)).toEqual(["B-7"]);
		const listed = await ok<{ items: Ids }>("bob", "search_items", {
			owner: aliceId,
		});
		expect(ids(listed.items)).toEqual([coat.id]);
		const { location } = await ok<{ location: { path: Ids } }>(
			"bob",
			"get_location",
			{ code: "B-7", owner: aliceId },
		);
		expect(location.path).toEqual([]);
		// A location share does not reach outfits.
		await expectNotFound("bob", "get_outfit", { outfitId: outfit.id });
		const wardrobes = await ok<{
			wardrobes: { access: string | null; sharedLocations: Ids }[];
		}>("bob", "list_wardrobes");
		expect(wardrobes.wardrobes[1]).toMatchObject({
			access: null,
			sharedLocations: [{ id: bag.id }],
		});

		// Alice revokes it; Bob's still-active token sees nothing on the next call.
		await deleteShare({ ...ALICE, id: aliceId, isAdmin: false }, grant.id);
		await expectNotFound("bob", "get_item", { itemId: coat.id });
		await expectNotFound("bob", "get_location", { locationId: bag.id });
		expect(
			(await ok<{ items: Ids }>("bob", "search_items", { owner: aliceId }))
				.items,
		).toEqual([]);
	});

	it("follows wardrobe and outfit shares and their revocation", async () => {
		const { aliceId, coat, scarf, outfit } = await aliceWardrobe();
		const alice = { ...ALICE, id: aliceId, isAdmin: false };
		const bobId = await userId(BOB);

		// Outfit share: the outfit, but not where its items are kept.
		const outfitGrant = await shareOutfit(outfit.id, bobId);
		const shared = await ok<{
			outfit: {
				access: string;
				items: { id: string; readable: boolean; location: unknown }[];
			};
		}>("bob", "get_outfit", { outfitId: outfit.id });
		expect(shared.outfit.access).toBe("view");
		expect(shared.outfit.items).toEqual([
			expect.objectContaining({ id: coat.id, readable: false, location: null }),
			expect.objectContaining({
				id: scarf.id,
				readable: false,
				location: null,
			}),
		]);
		await expectNotFound("bob", "get_item", { itemId: coat.id });
		await deleteOutfitShare(alice, outfit.id, outfitGrant.id);
		await expectNotFound("bob", "get_outfit", { outfitId: outfit.id });

		// Whole-wardrobe share: items, locations and outfits.
		const grant = await share(ALICE, BOB, "view");
		const outfits = await ok<{ outfits: Ids }>("bob", "search_outfits", {
			owner: aliceId,
		});
		expect(ids(outfits.outfits)).toEqual([outfit.id]);
		const { item } = await ok<{ item: { locationPath: unknown[] } }>(
			"bob",
			"get_item",
			{ itemId: coat.id },
		);
		expect(item.locationPath).toHaveLength(2);
		await deleteShare(alice, grant.id);
		expect(
			(await ok<{ outfits: Ids }>("bob", "search_outfits", { owner: aliceId }))
				.outfits,
		).toEqual([]);
		await expectNotFound("bob", "get_item", { itemId: coat.id });
	});

	it("refuses a user whose role was removed while their token is active", async () => {
		await aliceWardrobe();
		await ok("alice", "search_items");
		roles[ALICE.sub] = [];
		const response = await handler(
			new Request("https://wardrobe.example.test/mcp", {
				method: "POST",
				headers: {
					Authorization: "Bearer alice",
					"Content-Type": "application/json",
					"MCP-Protocol-Version": "2025-11-25",
				},
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 1,
					method: "tools/call",
					params: { name: "search_items", arguments: {} },
				}),
			}),
		);
		expect(response.status).toBe(403);
	});

	it("bounds a location's children and items", async () => {
		const aliceId = await userId(ALICE);
		const closet = await makeLocation({ ownerId: aliceId, kind: "closet" });
		for (let i = 0; i < 52; i++) {
			await makeLocation({
				ownerId: aliceId,
				code: `K-${String(i).padStart(2, "0")}`,
				parentId: closet.id,
			});
		}
		for (let i = 0; i < 12; i++) {
			await makeItem({ ownerId: aliceId, locationId: closet.id });
		}
		const { location } = await ok<{
			location: {
				children: Ids;
				childrenTruncated: boolean;
				items: Ids;
				itemsNextCursor: string | null;
				itemCount: number;
			};
		}>("alice", "get_location", { locationId: closet.id, itemLimit: 5 });
		expect(location.children).toHaveLength(50);
		expect(location.childrenTruncated).toBe(true);
		expect(location.items).toHaveLength(5);
		expect(location.itemCount).toBe(12);
		const more = await ok<{ items: Ids }>("alice", "search_items", {
			location: closet.id,
			cursor: location.itemsNextCursor,
			limit: 25,
		});
		expect(more.items).toHaveLength(7);
	});

	it("pages in bounded steps", async () => {
		const aliceId = await userId(ALICE);
		for (let i = 0; i < 30; i++) {
			await makeItem({ ownerId: aliceId, name: `Shirt ${i}` });
			await makeLocation({ ownerId: aliceId, code: `D-${i}`, kind: "drawer" });
		}
		const tooBig = await call("alice", "search_items", { limit: 26 });
		expect(tooBig.isError).toBe(true);
		expect(tooBig.structuredContent.error).toBe("invalid_arguments");

		const seen: string[] = [];
		let cursor: string | undefined;
		let pages = 0;
		do {
			const page = await ok<{ items: Ids; nextCursor: string | null }>(
				"alice",
				"search_items",
				{ cursor, limit: 10 },
			);
			expect(page.items.length).toBeLessThanOrEqual(10);
			seen.push(...page.items.map((i) => i.id));
			cursor = page.nextCursor ?? undefined;
			pages++;
		} while (cursor && pages < 10);
		expect(pages).toBe(3);
		expect(new Set(seen).size).toBe(30);

		const first = await ok<{ locations: Ids; nextCursor: string }>(
			"alice",
			"list_locations",
		);
		expect(first.locations).toHaveLength(25);
		const second = await ok<{ locations: Ids; nextCursor: string | null }>(
			"alice",
			"list_locations",
			{ cursor: first.nextCursor },
		);
		expect(second.locations).toHaveLength(5);
		expect(second.nextCursor).toBeNull();
		expect(
			new Set([...ids(first.locations), ...ids(second.locations)]).size,
		).toBe(30);
		const bad = await call("alice", "list_locations", { cursor: "bogus" });
		expect(bad.structuredContent.error).toBe("bad_request");

		const defaults = await ok<{ items: Ids }>("alice", "search_items");
		expect(defaults.items).toHaveLength(10);
	});
});
