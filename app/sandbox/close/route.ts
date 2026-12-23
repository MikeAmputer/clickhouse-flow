import { closeSandbox } from '../actions';

export const dynamic = 'force-dynamic';

export async function POST(request: Request): Promise<Response> {
	const result = await closeSandbox((await request.text()).trim());

	return new Response(null, { status: result.ok ? 204 : 500 });
}
