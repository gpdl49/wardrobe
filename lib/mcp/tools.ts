import { z } from "zod";
import {
	getItemInput,
	getLocationInput,
	getOutfitInput,
	listLocationsInput,
	listWardrobesInput,
	searchItemsInput,
	searchOutfitsInput,
} from "@/lib/mcp/schema";
import {
	getItemDetail,
	getLocationDetail,
	getOutfitDetail,
	listWardrobes,
	type McpToolContext,
	searchItems,
	searchLocations,
	searchOutfits,
} from "@/lib/mcp/service";

/** One MCP tool: its advertised definition and how to run it. */
export type McpTool = {
	name: string;
	title: string;
	description: string;
	input: z.ZodType<Record<string, unknown>>;
	run: (ctx: McpToolContext, input: never) => Promise<Record<string, unknown>>;
};

const tool = <S extends z.ZodType<Record<string, unknown>>>(def: {
	name: string;
	title: string;
	description: string;
	input: S;
	run: (
		ctx: McpToolContext,
		input: z.output<S>,
	) => Promise<Record<string, unknown>>;
}): McpTool => def as McpTool;

/** Every tool is read-only in this first cut, and none returns media. */
export const MCP_TOOLS: readonly McpTool[] = [
	tool({
		name: "list_wardrobes",
		title: "List wardrobes",
		description:
			"Your own wardrobe and the ones shared with you, with the user ids other tools take as `owner`. Shares can cover a whole wardrobe, single locations or single outfits.",
		input: listWardrobesInput,
		run: (ctx) => listWardrobes(ctx),
	}),
	tool({
		name: "search_items",
		title: "Search items",
		description:
			"Search clothing items in one wardrobe (default your own) by text, location, category, tag, season, status or colour. Each result says where the item is stored. Paged: pass nextCursor back as cursor.",
		input: searchItemsInput,
		run: searchItems,
	}),
	tool({
		name: "get_item",
		title: "Get item",
		description:
			"One item with its notes and where it is: the full path of storage locations you can see, outermost first.",
		input: getItemInput,
		run: (ctx, input) => getItemDetail(ctx, input.itemId),
	}),
	tool({
		name: "list_locations",
		title: "List storage locations",
		description:
			"Storage locations (closets, drawers, bags, suitcases) in one wardrobe, default your own, with item counts. Archived ones are hidden unless includeArchived. Paged.",
		input: listLocationsInput,
		run: searchLocations,
	}),
	tool({
		name: "get_location",
		title: "Get storage location",
		description:
			"One storage location by id or label code (e.g. B-07): where it is, what is nested in it and the first items directly in it. Use search_items with `location` for more items.",
		input: getLocationInput,
		run: getLocationDetail,
	}),
	tool({
		name: "search_outfits",
		title: "Search saved outfits",
		description:
			"Saved outfits in one wardrobe (default your own) by text, tag, season or contained item. Paged.",
		input: searchOutfitsInput,
		run: searchOutfits,
	}),
	tool({
		name: "get_outfit",
		title: "Get saved outfit",
		description:
			"One saved outfit with its items in order and where each item is stored, where you can see it.",
		input: getOutfitInput,
		run: (ctx, input) => getOutfitDetail(ctx, input.outfitId),
	}),
];

/** The tools/list entry for a tool. */
export function describeTool(t: McpTool) {
	return {
		name: t.name,
		title: t.title,
		description: t.description,
		inputSchema: z.toJSONSchema(t.input, { io: "input" }),
		annotations: {
			readOnlyHint: true,
			destructiveHint: false,
			idempotentHint: true,
			openWorldHint: false,
		},
	};
}
