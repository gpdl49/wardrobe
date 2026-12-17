import { mcpRuntime, notFound, onResourceHost } from "@/lib/mcp/runtime";

/**
 * RFC 9728 protected resource metadata for the MCP endpoint, at the
 * path-inserted location for https://<mcp host>/mcp. A 404 while the pilot
 * is off or on any other host.
 */
export const dynamic = "force-dynamic";

export function GET(request: Request): Response {
	const runtime = mcpRuntime();
	if (!runtime || !onResourceHost(request, runtime.settings)) {
		return notFound();
	}
	return Response.json(runtime.metadata, {
		headers: { "Cache-Control": "public, max-age=300" },
	});
}
