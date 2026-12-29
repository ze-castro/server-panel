import { text, type Handle } from '@sveltejs/kit';
import { allowedHost } from '$lib/server/host';

export const handle: Handle = ({ event, resolve }) => {
	if (!allowedHost(event.request.headers.get('host'))) {
		return text('Unknown host. Set ORIGIN to the URL you open the panel with.', { status: 403 });
	}
	return resolve(event);
};
