import type { IncomingMessage } from 'node:http';

/**
 * True when the request's Host header names this server: a loopback host at the server's own
 * port (`localhost:<port>`, `127.0.0.1:<port>`, `[::1]:<port>`) or the host the server is
 * bound to (a non-loopback `--host` is allowed, with a warning). A missing or any other Host
 * is refused, so a web page cannot reach the server through a rebound hostname. Consequences: a
 * reverse proxy or port mapping must forward (or rewrite) a Host that names the server and its
 * port, as the Vite dev proxy does with `changeOrigin`; and with `--host 0.0.0.0` a client that
 * uses another name or IP gets 403.
 */
export function hostHeaderAllowed(req: IncomingMessage, boundHost: string, port: number): boolean {
  const header = req.headers.host;
  if (typeof header !== 'string') return false;
  const bracket = (h: string): string => (h.includes(':') && !h.startsWith('[') ? `[${h}]` : h);
  const allowed = new Set([`localhost:${port}`, `127.0.0.1:${port}`, `[::1]:${port}`, `${bracket(boundHost.toLowerCase())}:${port}`]);
  return allowed.has(header.toLowerCase());
}
