import { type AccessContext, accessToLocation, loadAccess } from "@/lib/access";
import type { Viewer } from "@/lib/auth";
import { db } from "@/lib/db";
import { badRequest } from "@/lib/http/errors";
import { getItem, listItems } from "@/lib/items/service";
import {
	getLocationByCode,
	getLocationOverview,
	listLocations,
} from "@/lib/locations/service";
import {
	type McpItem,
	type McpLocation,
	type McpLocationRef,
	type McpOutfitSummary,
	toMcpItem,
	toMcpLocation,
	toMcpLocationRef,
	toMcpOutfitSummary,
	webLink,
} from "@/lib/mcp/present";
import {
	type GetLocationInput,
	type ListLocationsInput,
	MCP_PAGE,
	type SearchItemsInput,
	type SearchOutfitsInput,
} from "@/lib/mcp/schema";
import { getOutfit, listOutfits } from "@/lib/outfits/service";
import { listSharedWithMe } from "@/lib/shares/service";

/**
 * The read-only MCP tools. Each one goes through the same services as the
 * HTTP API, so lib/access decides what the caller sees: no access is a 404
 * ("not found"), whether the row is missing or someone else's.
 */

export type McpToolContext = {
	viewer: Viewer;
	/** Base URL for web links; relative paths without it. */
	webBaseUrl?: string;
};

type Page<K extends string, T> = { [key in K]: T[] } & {
	nextCursor: string | null;
};

/** Locations are few per wardrobe and listed whole, so they page by offset. */
const offsetCursor = {
	encode: (offset: number) =>
		Buffer.from(`o:${offset}`, "utf8").toString("base64url"),
	decode: (raw: string): number => {
		const match = /^o:(\d{1,6})$/.exec(
			Buffer.from(raw, "base64url").toString("utf8"),
		);
		if (!match) throw badRequest("Invalid cursor");
		return Number(match[1]);
	},
};

const MAX_DEPTH = 16;

/**
 * The readable ancestors of a location, outermost first. Stops at the first
 * one the caller cannot read, so a location shared on its own does not give
 * away where it is kept.
 */
async function readableAncestors(
	ctx: AccessContext,
	location: { ownerId: string; parentId: string | null },
): Promise<McpLocationRef[]> {
	const path: McpLocationRef[] = [];
	const seen = new Set<string>();
	let parentId = location.parentId;
	while (parentId && !seen.has(parentId) && path.length < MAX_DEPTH) {
		seen.add(parentId);
		const parent = await db().location.findUnique({
			where: { id: parentId },
			select: {
				id: true,
				ownerId: true,
				parentId: true,
				code: true,
				name: true,
				kind: true,
			},
		});
		if (
			!parent ||
			parent.ownerId !== location.ownerId ||
			!accessToLocation(ctx, parent)
		) {
			break;
		}
		path.unshift(toMcpLocationRef(parent));
		parentId = parent.parentId;
	}
	return path;
}

export type WardrobeEntry = {
	owner: { id: string; username: string | null; email: string | null };
	/** owner: your own; view/edit: the whole wardrobe is shared with you. */
	access: "owner" | "view" | "edit" | null;
	/** Locations shared with you on their own (and what is nested in them). */
	sharedLocations: {
		id: string;
		code: string;
		name: string;
		access: "view" | "edit";
	}[];
	/** Outfits shared with you on their own. */
	sharedOutfitCount: number;
};

export async function listWardrobes({
	viewer,
}: McpToolContext): Promise<{ wardrobes: WardrobeEntry[] }> {
	const [me, shares, outfitShares] = await Promise.all([
		db().user.findUniqueOrThrow({
			where: { id: viewer.id },
			select: { id: true, username: true, email: true },
		}),
		listSharedWithMe(viewer),
		db().outfitShare.findMany({
			where: { granteeId: viewer.id },
			select: {
				outfit: {
					select: {
						owner: { select: { id: true, username: true, email: true } },
					},
				},
			},
		}),
	]);
	const byOwner = new Map<string, WardrobeEntry>();
	const entry = (owner: WardrobeEntry["owner"]) => {
		let found = byOwner.get(owner.id);
		if (!found) {
			found = {
				owner,
				access: null,
				sharedLocations: [],
				sharedOutfitCount: 0,
			};
			byOwner.set(owner.id, found);
		}
		return found;
	};
	entry(me).access = "owner";
	for (const share of shares) {
		const wardrobe = entry(share.owner);
		if (share.location) {
			wardrobe.sharedLocations.push({
				...share.location,
				access: share.access,
			});
		} else if (wardrobe.access !== "owner") {
			wardrobe.access = share.access;
		}
	}
	for (const { outfit } of outfitShares) {
		if (outfit.owner.id !== viewer.id) entry(outfit.owner).sharedOutfitCount++;
	}
	return { wardrobes: [...byOwner.values()] };
}

export async function searchItems(
	{ viewer, webBaseUrl }: McpToolContext,
	input: SearchItemsInput,
): Promise<Page<"items", McpItem>> {
	const page = await listItems(viewer, {
		owner: input.owner,
		location: input.location,
		category: input.category,
		tag: input.tag,
		season: input.season,
		status: input.status,
		color: input.color,
		q: input.query,
		cursor: input.cursor,
		limit: Math.min(input.limit, MCP_PAGE.items.max),
	});
	return {
		items: page.items.map((item) => toMcpItem(item, webBaseUrl)),
		nextCursor: page.nextCursor,
	};
}

export type McpItemDetail = McpItem & {
	notes: string | null;
	material: string | null;
	pattern: string | null;
	/** Readable locations from the outermost down to the item's own. */
	locationPath: McpLocationRef[];
	/** When the item last moved, if ever. */
	lastMovedAt: string | null;
};

export async function getItemDetail(
	{ viewer, webBaseUrl }: McpToolContext,
	itemId: string,
): Promise<{ item: McpItemDetail }> {
	const item = await getItem(viewer, itemId);
	let locationPath: McpLocationRef[] = [];
	if (item.location) {
		const ctx = await loadAccess(viewer);
		const row = await db().location.findUniqueOrThrow({
			where: { id: item.location.id },
			select: { ownerId: true, parentId: true },
		});
		locationPath = [
			...(await readableAncestors(ctx, row)),
			toMcpLocationRef(item.location),
		];
	}
	return {
		item: {
			...toMcpItem(item, webBaseUrl),
			notes: item.notes,
			material: item.material,
			pattern: item.pattern,
			locationPath,
			lastMovedAt: item.movements[0]?.at ?? null,
		},
	};
}

export async function searchLocations(
	{ viewer, webBaseUrl }: McpToolContext,
	input: ListLocationsInput,
): Promise<Page<"locations", McpLocation>> {
	const all = await listLocations(viewer, {
		owner: input.owner,
		kind: input.kind,
		q: input.query,
		archived: input.includeArchived,
	});
	const offset = input.cursor ? offsetCursor.decode(input.cursor) : 0;
	const end = offset + input.limit;
	return {
		locations: all
			.slice(offset, end)
			.map((location) => toMcpLocation(location, webBaseUrl)),
		nextCursor: end < all.length ? offsetCursor.encode(end) : null,
	};
}

export type McpLocationDetail = McpLocation & {
	notes: string | null;
	/** Readable locations this one is inside, outermost first. */
	path: McpLocationRef[];
	children: McpLocation[];
	childrenTruncated: boolean;
	/** The first page of items directly in it. */
	items: McpItem[];
	/** Pass to search_items with `location` set to this id for more. */
	itemsNextCursor: string | null;
};

export async function getLocationDetail(
	ctx: McpToolContext,
	input: GetLocationInput,
): Promise<{ location: McpLocationDetail }> {
	const { viewer, webBaseUrl } = ctx;
	const id = input.locationId
		? input.locationId
		: (
				await getLocationByCode(
					viewer,
					input.code ?? "",
					input.owner ?? viewer.id,
				)
			).id;
	const max = MCP_PAGE.locationChildren;
	const location = await getLocationOverview(viewer, id, max);
	const access = await loadAccess(viewer);
	const [path, items] = await Promise.all([
		readableAncestors(access, location),
		searchItems(ctx, {
			owner: location.ownerId,
			location: location.id,
			limit: input.itemLimit,
		}),
	]);
	return {
		location: {
			...toMcpLocation(location, webBaseUrl),
			notes: location.notes,
			path,
			children: location.children.map((child) =>
				toMcpLocation(child, webBaseUrl),
			),
			childrenTruncated: location.childrenTruncated,
			items: items.items,
			itemsNextCursor: items.nextCursor,
		},
	};
}

export async function searchOutfits(
	{ viewer, webBaseUrl }: McpToolContext,
	input: SearchOutfitsInput,
): Promise<Page<"outfits", McpOutfitSummary>> {
	const page = await listOutfits(viewer, {
		owner: input.owner,
		q: input.query,
		tag: input.tag,
		season: input.season,
		item: input.itemId,
		cursor: input.cursor,
		limit: Math.min(input.limit, MCP_PAGE.outfits.max),
	});
	return {
		outfits: page.outfits.map((outfit) =>
			toMcpOutfitSummary(outfit, webBaseUrl),
		),
		nextCursor: page.nextCursor,
	};
}

export type McpOutfitDetail = McpOutfitSummary & {
	notes: string | null;
	owner: { id: string; username: string | null };
	/**
	 * Items in order. One you cannot read on its own (shared only through
	 * this outfit) has `readable: false` and no location.
	 */
	items: (McpItem & { readable: boolean })[];
};

export async function getOutfitDetail(
	{ viewer, webBaseUrl }: McpToolContext,
	outfitId: string,
): Promise<{ outfit: McpOutfitDetail }> {
	const outfit = await getOutfit(viewer, outfitId);
	const readable = new Set(outfit.readableItemIds);
	return {
		outfit: {
			...toMcpOutfitSummary(outfit, webBaseUrl),
			notes: outfit.notes,
			owner: { id: outfit.owner.id, username: outfit.owner.username },
			items: outfit.items.map((item) => {
				const isReadable = readable.has(item.id);
				return {
					...toMcpItem(item, webBaseUrl),
					location: isReadable ? toMcpItem(item).location : null,
					links: isReadable
						? webLink(webBaseUrl, `/items/${item.id}`)
						: webLink(webBaseUrl, `/outfits/${outfit.id}`),
					readable: isReadable,
				};
			}),
		},
	};
}
