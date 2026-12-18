import { createHash, timingSafeEqual } from 'crypto';
import { createMcpHandler, type McpHttpHandler } from '@modelcontextprotocol/server';
import { getConfig, type McpConfig } from '@/app/config';
import { createChFlowMcpServer } from './server';

export const dynamic = 'force-dynamic';

const handler: McpHttpHandler = createMcpHandler(createChFlowMcpServer);

function hasToken(request: Request, token: string): boolean {
	const provided: string | undefined = request.headers.get('authorization')?.match(/^Bearer\s+(.+)$/i)?.[1];
	const digest = (value: string): Buffer => createHash('sha256').update(value).digest();

	return provided !== undefined && timingSafeEqual(digest(provided), digest(token.trim()));
}

function isUsableToken(token: unknown): token is string {
	return typeof token === 'string' && token.trim() !== '';
}

function findRejection(request: Request, config: McpConfig): Response | null {
	if (config.enabled !== true) {
		return new Response('Not Found', { status: 404 });
	}

	if (request.headers.has('origin')) {
		return new Response('Requests from browsers are not allowed', { status: 403 });
	}

	const token: unknown = config.token;

	if (token === undefined) {
		return null;
	}

	if (!isUsableToken(token)) {
		console.error(
			'MCP: refusing requests because the token is empty or not a string. Set CHF_MCP_TOKEN or mcpConfig.token to a value, or remove it to allow access without a token.',
		);

		return new Response('The MCP endpoint is misconfigured. See the server logs.', { status: 503 });
	}

	if (!hasToken(request, token)) {
		return new Response('Unauthorized', { status: 401, headers: { 'WWW-Authenticate': 'Bearer' } });
	}

	return null;
}

async function handle(request: Request): Promise<Response> {
	return findRejection(request, getConfig().mcpConfig) ?? handler.fetch(request);
}

export { handle as GET, handle as POST, handle as DELETE };
