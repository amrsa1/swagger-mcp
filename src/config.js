import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import dotenv from 'dotenv';

const configPaths = [
  '.vscode/mcp.json', '.cursor/mcp.json', '.windsurf/mcp.json', 'mcp.json', '.mcp/config.json',
];
const settings = [
  'API_BASE_URL', 'API_DOCS_URL', 'API_KEY', 'API_USERNAME', 'API_PASSWORD', 'API_TIMEOUT_MS',
  'API_AUTH_TYPE', 'API_BEARER_TOKEN', 'API_KEY_NAME', 'API_KEY_IN', 'API_AUTH_SCHEMES',
  'OAUTH_TOKEN_URL', 'OAUTH_CLIENT_ID', 'OAUTH_CLIENT_SECRET', 'OAUTH_SCOPE', 'OAUTH_CLIENT_AUTH',
];
const authTypes = ['auto', 'none', 'basic', 'bearer', 'api-key', 'oauth2-client-credentials'];
const keyLocations = ['header', 'query', 'cookie'];
const schemeFields = ['key', 'token', 'username', 'password'];

function configuredValues(values) {
  return Object.fromEntries(settings.flatMap(key => {
    const value = values?.[key];
    return typeof value === 'string' && value.trim() ? [[key, value]] : [];
  }));
}

function readConfigFile(cwd, warn) {
  for (const candidate of configPaths) {
    try {
      const file = JSON.parse(readFileSync(resolve(cwd, candidate), 'utf8'));
      const values = configuredValues(
        file.servers?.['swagger-mcp']?.env ?? file.mcpServers?.['swagger-mcp']?.env,
      );
      if (Object.keys(values).length) return values;
    } catch (error) {
      if (error.code !== 'ENOENT') warn(`Unable to read MCP configuration from ${candidate}`);
    }
  }
  return {};
}

export function parseHttpUrl(value, label) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${label} must be a valid HTTP(S) URL`);
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash) {
    throw new Error(`${label} must be an HTTP(S) URL without user info or a fragment`);
  }
  return url;
}

function namedCredentials(value, env) {
  if (!value) return new Map();
  let entries;
  try {
    entries = JSON.parse(value);
  } catch {
    throw new Error('API_AUTH_SCHEMES must be a JSON object');
  }
  if (!entries || typeof entries !== 'object' || Array.isArray(entries)) {
    throw new Error('API_AUTH_SCHEMES must be a JSON object');
  }
  return new Map(Object.entries(entries).map(([name, entry]) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry) ||
        !Object.keys(entry).length || Boolean(entry.username) !== Boolean(entry.password)) {
      throw new Error(`Invalid API_AUTH_SCHEMES entry for "${name}"`);
    }
    const credentials = Object.entries(entry).map(([field, variable]) => {
      if (!schemeFields.includes(field) || typeof variable !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(variable)) {
        throw new Error(`Invalid credential mapping for scheme "${name}"`);
      }
      if (!Object.hasOwn(env, variable) || typeof env[variable] !== 'string' || !env[variable].trim()) {
        throw new Error(`Environment variable ${variable} is required by scheme "${name}"`);
      }
      return [field, env[variable]];
    });
    return [name, Object.fromEntries(credentials)];
  }));
}

function readAuth(values, env) {
  const type = values.API_AUTH_TYPE ?? 'auto';
  if (!authTypes.includes(type)) throw new Error(`API_AUTH_TYPE must be one of: ${authTypes.join(', ')}`);
  const keyIn = values.API_KEY_IN ?? 'header';
  if (!keyLocations.includes(keyIn)) throw new Error('API_KEY_IN must be header, query or cookie');
  const tokenSettings = ['OAUTH_TOKEN_URL', 'OAUTH_CLIENT_ID', 'OAUTH_CLIENT_SECRET'];
  let oauth;
  if (type !== 'none' && (type === 'oauth2-client-credentials' || tokenSettings.some(name => values[name]))) {
    if (!tokenSettings.every(name => values[name])) {
      throw new Error('OAuth requires OAUTH_TOKEN_URL, OAUTH_CLIENT_ID and OAUTH_CLIENT_SECRET');
    }
    const tokenUrl = parseHttpUrl(values.OAUTH_TOKEN_URL, 'OAUTH_TOKEN_URL');
    if (tokenUrl.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(tokenUrl.hostname)) {
      throw new Error('OAUTH_TOKEN_URL requires HTTPS outside loopback');
    }
    const clientAuth = values.OAUTH_CLIENT_AUTH ?? 'client_secret_basic';
    if (!['client_secret_basic', 'client_secret_post'].includes(clientAuth)) {
      throw new Error('OAUTH_CLIENT_AUTH must be client_secret_basic or client_secret_post');
    }
    oauth = { tokenUrl, clientAuth, clientId: values.OAUTH_CLIENT_ID, clientSecret: values.OAUTH_CLIENT_SECRET, scope: values.OAUTH_SCOPE };
  }
  if (type === 'basic' && !(values.API_USERNAME && values.API_PASSWORD)) {
    throw new Error('Basic authentication requires API_USERNAME and API_PASSWORD');
  }
  if (type === 'bearer' && !values.API_BEARER_TOKEN) throw new Error('Bearer authentication requires API_BEARER_TOKEN');
  if (type !== 'none' && values.API_BEARER_TOKEN && !/^[!-~]+$/.test(values.API_BEARER_TOKEN)) {
    throw new Error('API_BEARER_TOKEN must be a non-empty, printable token without spaces');
  }
  if (type === 'api-key' && !values.API_KEY) throw new Error('API key authentication requires API_KEY');

  return {
    type, keyIn,
    keyName: values.API_KEY_NAME ?? (keyIn === 'header' ? 'X-API-Key' : 'api_key'),
    key: values.API_KEY, token: values.API_BEARER_TOKEN,
    username: values.API_USERNAME, password: values.API_PASSWORD,
    named: type === 'auto' ? namedCredentials(values.API_AUTH_SCHEMES, env) : new Map(),
    oauth,
  };
}

export function readConfig({ cwd = process.cwd(), env = process.env, warn = console.error } = {}) {
  const dotenvValues = dotenv.config({ path: resolve(cwd, '.env'), processEnv: {}, quiet: true }).parsed;
  const environment = { ...configuredValues(dotenvValues), ...configuredValues(env) };
  // Keep the destination and credentials from the same configuration source.
  const values = Object.keys(environment).length ? environment : readConfigFile(cwd, warn);
  const baseUrl = values.API_BASE_URL && parseHttpUrl(values.API_BASE_URL, 'API_BASE_URL');
  if (baseUrl?.search) throw new Error('API_BASE_URL must not include a query string');
  if (values.API_DOCS_URL && !baseUrl) parseHttpUrl(values.API_DOCS_URL, 'API_DOCS_URL');

  const timeoutMs = values.API_TIMEOUT_MS === undefined ? 10_000 : Number(values.API_TIMEOUT_MS);
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120_000) {
    throw new Error('API_TIMEOUT_MS must be an integer from 1 to 120000');
  }

  return {
    baseUrl,
    docsUrl: values.API_DOCS_URL,
    auth: readAuth(values, { ...dotenvValues, ...env }),
    timeoutMs,
  };
}
