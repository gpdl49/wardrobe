import { z } from "zod";
import { ITEM_STATUSES, SEASONS } from "@/lib/items/schema";
import { LOCATION_KINDS } from "@/lib/locations/schema";

/**
 * Inputs of the read-only MCP tools (docs/mcp.md). Pages are small on
 * purpose: a tool result goes into a model's context, so the caps are lower
 * than the HTTP API's.
 */

export const MCP_PAGE = {
	items: { default: 10, max: 25 },
	outfits: { default: 10, max: 25 },
	locations: { default: 25, max: 50 },
	/** Items shown with one location; more come from search_items. */
	locationItems: { default: 10, max: 25 },
	/** Child locations shown with one location. */
	locationChildren: 50,
} as const;

const limit = (page: { default: number; max: number }) =>
	z
		.number()
		.int()
		.min(1)
		.max(page.max)
		.default(page.default)
		.describe(`Page size, 1-${page.max} (default ${page.default})`);

const cursor = z
	.string()
	.min(1)
	.max(200)
	.optional()
	.describe("nextCursor from the previous page");

const owner = z
	.uuid()
	.optional()
	.describe(
		"Whose wardrobe: a user id from list_wardrobes. Default: your own.",
	);

const text = (max: number) => z.string().trim().min(1).max(max);

export const listWardrobesInput = z.object({});

export const searchItemsInput = z.object({
	query: text(200)
		.optional()
		.describe("Matches name, brand, notes, material, pattern and tags"),
	owner,
	location: text(64)
		.optional()
		.describe("Location id or code (e.g. B-07); only items directly in it"),
	category: text(100)
		.optional()
		.describe("Category id or slug; includes subcategories"),
	tag: z.string().trim().toLowerCase().min(1).max(64).optional(),
	season: z.enum(SEASONS).optional(),
	status: z.enum(ITEM_STATUSES).optional(),
	color: z
		.string()
		.trim()
		.toLowerCase()
		.min(1)
		.max(50)
		.optional()
		.describe('Palette colour name, e.g. "navy"'),
	cursor,
	limit: limit(MCP_PAGE.items),
});

export const getItemInput = z.object({
	itemId: z.uuid(),
});

export const listLocationsInput = z.object({
	owner,
	kind: z.enum(LOCATION_KINDS).optional(),
	query: text(200).optional().describe("Matches code, name and notes"),
	includeArchived: z.boolean().default(false),
	cursor,
	limit: limit(MCP_PAGE.locations),
});

export const getLocationInput = z
	.object({
		locationId: z.uuid().optional(),
		code: text(32)
			.optional()
			.describe("Label code such as B-07, looked up in one wardrobe"),
		owner,
		itemLimit: limit(MCP_PAGE.locationItems),
	})
	.refine((v) => Boolean(v.locationId) !== Boolean(v.code), {
		message: "Give exactly one of locationId or code",
	});

export const searchOutfitsInput = z.object({
	query: text(200).optional().describe("Matches outfit name and notes"),
	owner,
	tag: z.string().trim().toLowerCase().min(1).max(64).optional(),
	season: z.enum(SEASONS).optional(),
	itemId: z.uuid().optional().describe("Only outfits containing this item"),
	cursor,
	limit: limit(MCP_PAGE.outfits),
});

export const getOutfitInput = z.object({
	outfitId: z.uuid(),
});

export type SearchItemsInput = z.output<typeof searchItemsInput>;
export type ListLocationsInput = z.output<typeof listLocationsInput>;
export type GetLocationInput = z.output<typeof getLocationInput>;
export type SearchOutfitsInput = z.output<typeof searchOutfitsInput>;
