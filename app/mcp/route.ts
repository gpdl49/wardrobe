import { mcpRuntime, notFound, onResourceHost } from "@/lib/mcp/runtime";

/**
 * The MCP pilot endpoint (docs/mcp.md). Reached only through the native
 * gateway on the MCP host; a 404 while the pilot is off or on any other host.
 * The handler authenticates every request itself (bearer introspection).
 */
export const dynamic = "force-dynamic";

async function handle(request: Request): Promise<Response> {
	const runtime = mcpRuntime();
	if (!runtime || !onResourceHost(request, runtime.settings)) {
		return notFound();
	}
	return runtime.handle(request);
}

export const POST = handle;
export const GET = handle;
export const DELETE = handle;
