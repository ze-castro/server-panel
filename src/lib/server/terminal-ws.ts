import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import type { Client, ClientChannel } from 'ssh2';
import { WebSocketServer, type RawData, type WebSocket } from 'ws';
import { ACCESS_HEADER, verifyAccess, type AccessSession } from './access';
import { allowedHost } from './host';
import { connect } from './ssh';

export const TERMINAL_PATH = '/ws/terminal';

// Bun swaps in its own `ws`, which ignores maxPayload, so the size is also checked per message.
const MAX_MESSAGE_BYTES = 64 * 1024;
const MAX_SESSIONS = 10; // each one is its own SSH connection
// Output flow control: the browser acknowledges what it has rendered. (Bun's bufferedAmount and
// send callbacks don't reflect what the client has actually received.)
const PAUSE_ABOVE_BYTES = 1024 * 1024;
const RESUME_BELOW_BYTES = 512 * 1024;

const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE_BYTES });

function reject(socket: Duplex, status: string): true {
	socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`);
	return true;
}

// Blocks cross-site WebSocket hijacking: a malicious page could otherwise open a terminal using
// your Cloudflare Access cookie, since browsers send cookies on cross-origin WebSocket requests.
function sameOrigin(req: IncomingMessage): boolean {
	const origin = req.headers.origin;
	if (!origin) return false;
	try {
		return new URL(origin).host === req.headers.host;
	} catch {
		return false;
	}
}

/** Returns false if the request isn't for the terminal, so the caller can pass it on. */
export async function handleUpgrade(
	req: IncomingMessage,
	socket: Duplex,
	head: Buffer
): Promise<boolean> {
	const url = new URL(req.url ?? '/', 'http://localhost');
	if (url.pathname !== TERMINAL_PATH) return false;

	if (!allowedHost(req.headers.host) || !sameOrigin(req)) return reject(socket, '403 Forbidden');

	// Nothing else listens for errors until ws takes over; a reset during the check would crash us.
	const destroy = () => socket.destroy();
	socket.on('error', destroy);
	const session = await verifyAccess(req.headers[ACCESS_HEADER]);
	if (!session) return reject(socket, '403 Forbidden');
	socket.off('error', destroy);

	wss.handleUpgrade(req, socket, head, (ws) => void startSession(ws, url, session));
	return true;
}

function dimension(value: string | null | undefined, fallback: number): number {
	const n = Number(value);
	return Number.isInteger(n) && n > 0 && n <= 1000 ? n : fallback;
}

function toBuffer(data: RawData): Buffer {
	if (Buffer.isBuffer(data)) return data;
	if (Array.isArray(data)) return Buffer.concat(data);
	return Buffer.from(data);
}

function handleMessage(
	stream: ClientChannel,
	data: RawData,
	isBinary: boolean,
	acknowledge: (bytes: number) => void
): void {
	// Binary frames = keystrokes; text frames = JSON control messages.
	if (isBinary) return void stream.write(toBuffer(data));
	try {
		const msg = JSON.parse(toBuffer(data).toString()) as {
			type?: string;
			cols?: unknown;
			rows?: unknown;
			bytes?: unknown;
		};
		if (msg.type === 'ack' && Number.isInteger(msg.bytes) && (msg.bytes as number) > 0) {
			acknowledge(msg.bytes as number);
		}
		if (msg.type === 'resize') {
			const cols = dimension(String(msg.cols), 0);
			const rows = dimension(String(msg.rows), 0);
			if (cols && rows) stream.setWindow(rows, cols, 0, 0);
		}
	} catch {
		// ignore malformed control messages
	}
}

const MAX_QUEUED_MESSAGES = 256;

async function startSession(ws: WebSocket, url: URL, session: AccessSession): Promise<void> {
	// A listener is required: an unhandled 'error' would crash the process.
	ws.on('error', (err) => console.error('[terminal]', err.message));
	if (wss.clients.size > MAX_SESSIONS) return ws.close(1013, 'Too many open terminals');

	let client: Client | undefined;
	let stream: ClientChannel | undefined;
	let closed = false;
	let unacknowledged = 0;

	const acknowledge = (bytes: number) => {
		unacknowledged = Math.max(0, unacknowledged - bytes);
		if (unacknowledged < RESUME_BELOW_BYTES) {
			stream?.resume();
			stream?.stderr.resume();
		}
	};

	// Input can arrive before the SSH shell is ready; queue it instead of dropping it.
	const queue: [RawData, boolean][] = [];
	ws.on('message', (data, isBinary) => {
		if (closed) return;
		if (toBuffer(data).length > MAX_MESSAGE_BYTES) return ws.close(1009, 'Message too large');
		if (stream) handleMessage(stream, data, isBinary, acknowledge);
		else if (queue.length < MAX_QUEUED_MESSAGES) queue.push([data, isBinary]);
	});

	// Heartbeat: detects dead peers and keeps idle sessions from being cut by proxies.
	let alive = true;
	ws.on('pong', () => (alive = true));
	const heartbeat = setInterval(() => {
		if (!alive) return ws.terminate();
		alive = false;
		ws.ping();
	}, 30_000);

	// Ends the shell right away, without waiting for the browser to complete the close handshake.
	const end = () => {
		closed = true;
		clearInterval(heartbeat);
		clearTimeout(expiry);
		client?.end();
	};

	// An open terminal must not outlive the Access session that authorised it.
	const expiry = Number.isFinite(session.expiresAt)
		? setTimeout(
				() => {
					end();
					ws.close(1008, 'Session expired. Reload the page to sign in again.');
				},
				Math.min(session.expiresAt - Date.now(), 2 ** 31 - 1) // setTimeout's maximum
			)
		: undefined;

	ws.once('close', end);

	try {
		client = await connect();
	} catch (err) {
		console.error('[terminal] ssh connect failed', err);
		ws.close(1011, 'SSH connection failed');
		return;
	}
	// The browser may have gone away while we were connecting.
	if (closed) return void client.end();

	const cols = dimension(url.searchParams.get('cols'), 80);
	const rows = dimension(url.searchParams.get('rows'), 24);

	client.shell({ term: 'xterm-256color', cols, rows }, (err, channel) => {
		if (closed) return;
		if (err) {
			ws.close(1011, 'Could not start a shell');
			return;
		}
		const forward = (chunk: Buffer) => {
			if (ws.readyState !== ws.OPEN) return;
			ws.send(chunk);
			unacknowledged += chunk.length;
			// Stops reading from SSH, which in turn makes the remote program wait.
			if (unacknowledged > PAUSE_ABOVE_BYTES) {
				channel.pause();
				channel.stderr.pause();
			}
		};
		channel.on('data', forward);
		channel.stderr.on('data', forward);
		channel.on('close', () => ws.close(1000, 'Shell exited'));

		stream = channel;
		for (const [data, isBinary] of queue.splice(0)) handleMessage(channel, data, isBinary, acknowledge);
	});
}
