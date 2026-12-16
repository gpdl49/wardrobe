import type {
	Access,
	ItemSummaryDto,
	LocationKind,
	LocationRef,
} from "@/lib/api/types";

/**
 * Compact MCP shapes. They carry ids, names and where things are, plus a web
 * link, and leave media out (photos, cover images, Immich assets) along with
 * analyses and timestamps a model rarely needs.
 */

export type Links = { web: string };

/** Absolute when a base URL is configured, otherwise an app-relative path. */
export function webLink(base: string | undefined, path: string): Links {
	return { web: base ? new URL(path, base).toString() : path };
}

export type McpLocationRef = {
	id: string;
	code: string;
	name: string;
	kind: LocationKind;
};

export const toMcpLocationRef = (ref: LocationRef): McpLocationRef => ({
	id: ref.id,
	code: ref.code,
	name: ref.name,
	kind: ref.kind,
});

export type McpItem = {
	id: string;
	ownerId: string;
	access: Access;
	name: string | null;
	category: string | null;
	brand: string | null;
	size: string | null;
	colors: string[];
	seasons: string[];
	status: string;
	tags: string[];
	location: McpLocationRef | null;
	links: Links;
};

export function toMcpItem(item: ItemSummaryDto, base?: string): McpItem {
	return {
		id: item.id,
		ownerId: item.ownerId,
		access: item.access,
		name: item.name,
		category: item.category?.name ?? null,
		brand: item.brand,
		size: item.size,
		colors: item.colors.map((c) => c.name),
		seasons: item.seasons,
		status: item.status,
		tags: item.tags,
		location: item.location ? toMcpLocationRef(item.location) : null,
		links: webLink(base, `/items/${item.id}`),
	};
}

export type McpLocation = McpLocationRef & {
	ownerId: string;
	access: Access;
	itemCount: number;
	archived: boolean;
	links: Links;
};

export function toMcpLocation(
	location: {
		id: string;
		ownerId: string;
		access: Access;
		kind: LocationKind;
		code: string;
		name: string;
		itemCount: number;
		archivedAt: Date | string | null;
	},
	base?: string,
): McpLocation {
	return {
		id: location.id,
		code: location.code,
		name: location.name,
		kind: location.kind,
		ownerId: location.ownerId,
		access: location.access,
		itemCount: location.itemCount,
		archived: location.archivedAt !== null,
		links: webLink(base, `/locations/${location.id}`),
	};
}

export type McpOutfitSummary = {
	id: string;
	ownerId: string;
	access: Access;
	name: string;
	seasons: string[];
	tags: string[];
	itemCount: number;
	links: Links;
};

export function toMcpOutfitSummary(
	outfit: {
		id: string;
		ownerId: string;
		access: Access;
		name: string;
		seasons: string[];
		tags: string[];
		itemCount: number;
	},
	base?: string,
): McpOutfitSummary {
	return {
		id: outfit.id,
		ownerId: outfit.ownerId,
		access: outfit.access,
		name: outfit.name,
		seasons: outfit.seasons,
		tags: outfit.tags,
		itemCount: outfit.itemCount,
		links: webLink(base, `/outfits/${outfit.id}`),
	};
}
