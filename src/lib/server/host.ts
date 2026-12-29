// No $env/$lib imports: also loaded by server.ts (through terminal-ws.ts) outside SvelteKit.

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

function hostname(url: string): string | null {
	try {
		return new URL(url).hostname;
	} catch {
		return null;
	}
}

/**
 * Blocks DNS rebinding: a malicious site can point its own domain at 127.0.0.1, so that Origin and
 * Host agree with each other. Only names we know are ours get through: loopback, and ORIGIN's.
 */
export function allowedHost(host: string | null | undefined): boolean {
	if (!host) return false;
	const name = hostname(`http://${host}`);
	if (!name) return false;
	return LOOPBACK.has(name) || name === hostname(process.env.ORIGIN ?? '');
}
