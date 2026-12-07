import { parseHttpUrl } from './config.js';

const maxBodyBytes = 5 * 1024 * 1024;
const redirectStatuses = new Set([301, 302, 303, 307, 308]);

export function buildApiUrl(baseUrl, path, params = {}) {
  if (!baseUrl) throw new Error('API_BASE_URL is required to execute API requests');

  const prefix = baseUrl.pathname.replace(/\/+$/, '');
  const absolute = /^[a-z][a-z\d+.-]*:/i.test(path);
  const url = absolute
    ? parseHttpUrl(path, 'Endpoint URL')
    : new URL(`${baseUrl.origin}${prefix}/${path.replace(/^\/+/, '')}`);

  if (url.origin !== baseUrl.origin || (prefix &&
    url.pathname !== prefix && !url.pathname.startsWith(`${prefix}/`))) {
    throw new Error('Endpoint must be within API_BASE_URL');
  }
  if (url.hash) throw new Error('Endpoint path must not include a URL fragment');

  for (const [name, value] of Object.entries(params)) {
    for (const item of Array.isArray(value) ? value : [value]) {
      url.searchParams.append(name, String(item));
    }
  }
  return url;
}

export function resolveDocsUrl(value, baseUrl) {
  if (/^[a-z][a-z\d+.-]*:/i.test(value)) return parseHttpUrl(value, 'Documentation URL');
  if (!baseUrl) return parseHttpUrl(value, 'Documentation URL');
  return buildApiUrl(baseUrl, value);
}

export function isJsonMediaType(value = '') {
  return /^application\/(?:json|[^/;]+\+json)(?:\s*;|$)/i.test(value);
}

async function readBody(response) {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const parts = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBodyBytes) {
        await reader.cancel();
        throw new Error('HTTP response exceeded 5 MiB');
      }
      parts.push(decoder.decode(value, { stream: true }));
    }
    parts.push(decoder.decode());
    return parts.join('');
  } finally {
    reader.releaseLock();
  }
}

export async function requestHttp(url, { followDocsRedirects = false, ...options }) {
  const origin = url.origin;
  let redirects = 0;
  for (;;) {
    let response;
    try {
      response = await fetch(url, { ...options, redirect: 'manual' });
    } catch {
      if (options.signal.aborted) throw new Error('HTTP request timed out');
      throw new Error('HTTP request could not connect');
    }

    const location = response.headers.get('location');
    if (followDocsRedirects && redirectStatuses.has(response.status) && location) {
      await response.body?.cancel();
      if (redirects++ >= 5) throw new Error('Too many documentation redirects');
      url = parseHttpUrl(new URL(location, url).href, 'Documentation redirect URL');
      if (url.origin !== origin) throw new Error('Documentation redirect changed origin');
      continue;
    }

    if (followDocsRedirects && !response.ok) {
      await response.body?.cancel();
      throw new Error(`Documentation request returned HTTP ${response.status}`);
    }

    try {
      return { response, text: await readBody(response), url };
    } catch (error) {
      if (options.signal.aborted) throw new Error('HTTP request timed out');
      throw error;
    }
  }
}
