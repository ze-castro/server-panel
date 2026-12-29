import { text, type Handle } from '@sveltejs/kit';
import { ACCESS_HEADER, verifyAccess } from '$lib/server/access';
import { allowedHost } from '$lib/server/host';

export const handle: Handle = async ({ event, resolve }) => {
	if (!allowedHost(event.request.headers.get('host'))) {
		return text('Unknown host. Set ORIGIN to the URL you open the panel with.', { status: 403 });
	}
	if (!(await verifyAccess(event.request.headers.get(ACCESS_HEADER)))) {
		return text('Cloudflare Access sign-in required.', { status: 403 });
	}
	const response = await resolve(event);
	// The Content-Security-Policy is set in vite.config.ts.
	response.headers.set('x-frame-options', 'DENY');
	response.headers.set('x-content-type-options', 'nosniff');
	response.headers.set('referrer-policy', 'same-origin');
	return response;
};
