// No $env/$lib imports: also loaded by server.ts (through terminal-ws.ts) outside SvelteKit.
import { createRemoteJWKSet, jwtVerify } from 'jose';

/** Cloudflare adds this to every request that passed Access, including WebSocket upgrades. */
export const ACCESS_HEADER = 'cf-access-jwt-assertion';

type Verify = (token: string) => Promise<{ payload: { exp?: number } }>;

/** expiresAt is in epoch milliseconds; Infinity when the check is off. */
export type AccessSession = { expiresAt: number };

let verifier: Verify | null | undefined;

// null = the check is turned off. Lazy so the env is read at runtime, after Vite has loaded .env.
function createVerifier(): Verify | null {
	const domain = (process.env.CF_ACCESS_TEAM_DOMAIN ?? '').replace(/^https:\/\//, '').replace(/\/+$/, '');
	const audience = process.env.CF_ACCESS_AUD;
	if (!domain && !audience) {
		console.warn('[access] CF_ACCESS_TEAM_DOMAIN and CF_ACCESS_AUD are not set: requests are NOT verified');
		return null;
	}
	// Half configured is a mistake, so reject everything instead of silently skipping the check.
	if (!domain || !audience) {
		return () => Promise.reject(new Error('Set both CF_ACCESS_TEAM_DOMAIN and CF_ACCESS_AUD'));
	}
	const issuer = `https://${domain}`;
	// Fetches Cloudflare's public keys on demand, caches them and picks up rotations.
	const keys = createRemoteJWKSet(new URL(`${issuer}/cdn-cgi/access/certs`));
	return (token) =>
		jwtVerify(token, keys, { issuer, audience, algorithms: ['RS256'], requiredClaims: ['exp'] });
}

/** Null unless the request carries a valid Access token for this application, or the check is off. */
export async function verifyAccess(
	token: string | string[] | null | undefined
): Promise<AccessSession | null> {
	if (verifier === undefined) verifier = createVerifier();
	if (verifier === null) return { expiresAt: Infinity };
	if (typeof token !== 'string' || !token) {
		console.warn('[access] rejected a request without an Access token');
		return null;
	}
	try {
		const { payload } = await verifier(token);
		return { expiresAt: payload.exp! * 1000 }; // exp is a required claim
	} catch (err) {
		console.warn('[access] rejected:', err instanceof Error ? err.message : err);
		return null;
	}
}
