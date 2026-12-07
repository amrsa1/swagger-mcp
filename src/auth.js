import { requestHttp } from './http.js';

const keyLocations = new Set(['header', 'query', 'cookie']);
const managedHeaders = new Set([
  'connection', 'content-length', 'expect', 'host', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade',
]);
const bearerToken = /^[!-~]+$/;

export function isBearerToken(value) {
  return typeof value === 'string' && bearerToken.test(value);
}

function authorization(scheme, credential) {
  return { place: 'header', name: 'Authorization', value: `${scheme} ${credential}` };
}

function basic(username, password) {
  if (username && password) {
    return authorization('Basic', Buffer.from(`${username}:${password}`).toString('base64'));
  }
}

function bearer(token) {
  if (!token) return undefined;
  if (!isBearerToken(token)) throw new Error('Configured Bearer token is invalid');
  return authorization('Bearer', token);
}

function legacyBearer(token) {
  const header = bearer(token);
  if (header) return { ...header, legacy: true };
}

function apiKey(place, name, key) {
  if (key && keyLocations.has(place) && typeof name === 'string' && name) {
    return { place, name, value: key };
  }
}

const oauthHeader = { place: 'header', name: 'Authorization', oauth: true };
const providedHeader = { place: 'header', name: 'Authorization', provided: true };
const credentials = (...entries) => entries.filter(Boolean);

function target({ place, name }) {
  return `${place}:${place === 'header' ? name.toLowerCase() : name}`;
}

function canCombine(plan) {
  return plan.every((credential, index) => !plan.slice(0, index).some(other =>
    target(credential) === target(other) &&
    (credential.value !== other.value || credential.oauth !== other.oauth || credential.provided !== other.provided)));
}

export function requestHeaders(input) {
  let headers;
  try {
    headers = new Headers(input);
  } catch {
    throw new Error('Invalid HTTP header name or value');
  }
  for (const name of headers.keys()) {
    if (managedHeaders.has(name)) throw new Error(`The ${name} header is managed by the HTTP client`);
  }
  return headers;
}

export function applyCredentials(url, headers, plan) {
  const cookies = [];
  try {
    for (const { place, name, value, provided } of plan) {
      if (provided) continue;
      if (place === 'query') {
        if (!url.searchParams.has(name)) url.searchParams.set(name, value);
      } else if (place === 'cookie') {
        cookies.push(`${encodeURIComponent(name)}=${encodeURIComponent(value)}`);
      } else if (!headers.has(name)) {
        if (managedHeaders.has(name.toLowerCase())) throw new Error('Transport-managed header');
        headers.set(name, value);
      }
    }
    const existing = headers.get('cookie');
    if (cookies.length) {
      const current = new Set((existing ?? '').split(';').map(cookie => cookie.trim().split('=', 1)[0]));
      const additions = cookies.filter(cookie => !current.has(cookie.split('=', 1)[0]));
      if (additions.length) headers.set('cookie', [existing, ...additions].filter(Boolean).join('; '));
    }
  } catch {
    throw new Error('The configured authentication could not be applied');
  }
}

export function reportUrl(url, plan) {
  const reported = new URL(url);
  for (const { place, name, value } of plan) {
    if (place !== 'query') continue;
    const values = reported.searchParams.getAll(name);
    if (!values.includes(value)) continue;
    reported.searchParams.delete(name);
    for (const item of values) reported.searchParams.append(name, item === value ? '[redacted]' : item);
  }
  return reported;
}

export class ApiAuth {
  #config;
  #pending;
  #active;

  constructor(config) {
    this.#config = config;
  }

  get legacyLogin() {
    const { type, username, password } = this.#config;
    if (type === 'auto' && username && password) return { username, password };
  }

  #defaultAuth(sessionToken, customAuth) {
    const { type, key, keyIn, keyName, username, password, token, oauth } = this.#config;
    if (type === 'none') return [];
    if (type === 'api-key') return credentials(apiKey(keyIn, keyName, key));
    if (customAuth) return [];
    if (type === 'basic') return credentials(basic(username, password));
    if (type === 'bearer') return credentials(bearer(token));
    if (type === 'oauth2-client-credentials') return [oauthHeader];
    const bearerValue = sessionToken ?? token ?? (isBearerToken(key) ? key : undefined);
    return credentials(legacyBearer(bearerValue) ?? basic(username, password) ?? (oauth && oauthHeader));
  }

  #forScheme({ name, scheme }, sessionToken, customAuth) {
    if (!scheme) return undefined;
    const named = this.#config.named.get(name);
    const { key, token, username, password } = named ?? this.#config;
    const http = scheme.type === 'http' && scheme.scheme?.toLowerCase();
    if (scheme.type === 'apiKey') return apiKey(scheme.in, scheme.name, key);
    if (scheme.type === 'basic' || http === 'basic') {
      return customAuth ? providedHeader : basic(username, password);
    }
    const oauth = !named && this.#config.oauth && scheme.type === 'oauth2';
    if (http === 'bearer' || ['oauth2', 'openIdConnect'].includes(scheme.type)) {
      if (customAuth) return providedHeader;
      if (named) return bearer(token);
      return legacyBearer(sessionToken ?? token) ?? (oauth ? oauthHeader : undefined) ??
        (isBearerToken(key) ? legacyBearer(key) : undefined);
    }
  }

  plan(requirements, sessionToken, customAuth = false) {
    if (this.#config.type !== 'auto' || requirements === undefined) {
      return this.#defaultAuth(sessionToken, customAuth);
    }
    for (const requirement of requirements) {
      const plan = requirement.map(scheme => this.#forScheme(scheme, sessionToken, customAuth));
      if (plan.every(Boolean) && canCombine(plan)) return plan;
    }
    return [];
  }

  async materialize(plan, signal) {
    if (!plan.some(entry => entry.oauth)) return plan;
    const token = await this.#oauthToken(signal);
    return plan.map(entry => entry.oauth ? { ...bearer(token), oauth: true } : entry);
  }

  async refresh(rejected, signal) {
    const token = await this.#oauthToken(signal, rejected.value.slice('Bearer '.length));
    return bearer(token).value;
  }

  async #oauthToken(signal, rejectedToken) {
    if (this.#active?.until > Date.now() && this.#active.token !== rejectedToken) return this.#active.token;
    if (this.#pending) return this.#pending;
    this.#pending = this.#fetchToken(signal);
    try {
      return await this.#pending;
    } finally {
      this.#pending = undefined;
    }
  }

  async #fetchToken(signal) {
    const { tokenUrl, clientAuth, clientId, clientSecret, scope } = this.#config.oauth;
    const form = new URLSearchParams({ grant_type: 'client_credentials' });
    const headers = { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' };
    if (scope) form.set('scope', scope);
    if (clientAuth === 'client_secret_post') {
      form.set('client_id', clientId);
      form.set('client_secret', clientSecret);
    } else {
      const encode = value => new URLSearchParams({ credential: value }).toString().slice('credential='.length);
      headers.Authorization = basic(encode(clientId), encode(clientSecret)).value;
    }

    const { response, text } = await requestHttp(tokenUrl, { method: 'POST', headers, body: form, signal });
    if (!response.ok) throw new Error(`OAuth token endpoint returned HTTP ${response.status}`);
    let payload;
    try {
      payload = JSON.parse(text);
    } catch {
      throw new Error('OAuth token endpoint returned an invalid response');
    }
    if (!isBearerToken(payload?.access_token) || typeof payload?.token_type !== 'string' ||
        payload.token_type.toLowerCase() !== 'bearer') {
      throw new Error('OAuth token endpoint did not return a Bearer access token');
    }
    const seconds = payload.expires_in == null ? NaN : Number(payload.expires_in);
    const lifetime = Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : 300_000;
    this.#active = {
      token: payload.access_token,
      until: Date.now() + lifetime - Math.min(30_000, lifetime / 10),
    };
    return this.#active.token;
  }
}
