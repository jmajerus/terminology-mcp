/** The read-only public listener's port: TERMINOLOGY_PUBLIC_PORT, 8001 by default as in the sibling services, or null for none. */
export function publicPort(value: string | undefined, mainPort: number): number | null {
  const raw = value?.trim();
  // An instance whose own port is 8001 (a second local copy, say) simply has no public listener by default.
  if (!raw) return mainPort === 8001 ? null : 8001;
  if (raw.toLowerCase() === 'off') return null;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('TERMINOLOGY_PUBLIC_PORT must be off or between 1 and 65535.');
  if (port === mainPort) throw new Error('TERMINOLOGY_PUBLIC_PORT must differ from PORT.');
  return port;
}

const loopback = new Set(['localhost', '127.0.0.1', '[::1]']);

export function allowedOrigins(values: string[] = []): Map<string, string> {
  const result = new Map<string, string>();
  for (const value of values) {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
        url.pathname !== '/' || url.search || url.hash)
      throw new Error('TERMINOLOGY_ORIGINS must contain HTTP(S) origins without paths or credentials.');
    if (result.has(url.host) && result.get(url.host) !== url.origin)
      throw new Error('Configure only one scheme per public host.');
    result.set(url.host, url.origin);
  }
  return result;
}

export function requestOrigin(host: string | undefined, origins: Map<string, string>, scheme?: 'https:'): string | null {
  if (!host || /[\s/@?#\\]/.test(host)) return null;
  try {
    const url = new URL(`http://${host}`);
    if (url.host.toLowerCase() !== host.toLowerCase()) return null;
    if (scheme) return `${scheme}//${url.host}`;
    return origins.get(url.host) ?? (loopback.has(url.hostname) ? url.origin : null);
  } catch { return null; }
}
