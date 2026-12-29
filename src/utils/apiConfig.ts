/**
 * Optional API base URL configuration.
 * - Default (unset/empty): same-origin relative requests (e.g. `/api/auth/login`),
 *   recommended when served via Cloudflare Workers proxy or unified Express server.
 * - Separate backend deployment: set `VITE_API_BASE_URL` at build time
 *   (e.g. `https://api.familyweb.in`).
 */
function normalizeBaseUrl(raw?: string): string {
  const trimmed = (raw || '').trim();
  if (!trimmed) return '';
  return trimmed.replace(/\/+$/, '');
}

const metaEnv = (import.meta as { env?: Record<string, string | undefined> }).env;

export const API_BASE_URL = normalizeBaseUrl(metaEnv?.VITE_API_BASE_URL);

/**
 * Resolves an API path against `VITE_API_BASE_URL` when configured,
 * otherwise preserves same-origin `/api/...` paths.
 */
export function apiUrl(path: string): string {
  if (/^https?:\/\//i.test(path)) {
    return path;
  }
  const normalizedPath = path.startsWith('/') ? path : `/${path}`;
  return API_BASE_URL ? `${API_BASE_URL}${normalizedPath}` : normalizedPath;
}
