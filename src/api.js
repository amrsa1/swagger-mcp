import { ApiAuth, applyCredentials, isBearerToken, reportUrl, requestHeaders } from './auth.js';
import { buildApiUrl, isJsonMediaType, requestHttp, resolveDocsUrl } from './http.js';
import { OpenApiDocument, parseDocument } from './openapi.js';

const commonDocsPaths = [
  '/api-docs', '/api-docs.json', '/api-docs/swagger.json', '/api-docs/v1/swagger.json',
  '/swagger', '/swagger.json', '/swagger/v1/swagger.json',
  '/openapi', '/openapi.json', '/openapi.yaml', '/swagger.yaml',
  '/swagger-ui', '/swagger-ui.json', '/swagger-ui/swagger.json',
  '/docs', '/docs.json', '/docs/swagger.json',
];
const loginPaths = [
  '/auth/login', '/auth/signin', '/auth/sign-in', '/login', '/signin', '/sign-in',
  '/token', '/auth/token', '/oauth/token',
];
const loginMethods = new Set(['POST', 'PUT']);
const retriableMethods = new Set(['GET', 'HEAD', 'OPTIONS']);
const registrationPath = /\/(?:signup|sign-up|register)\/?$/i;
const tokenFields = ['accessToken', 'access_token', 'token', 'id_token', 'jwt', 'auth_token', 'api_key', 'apiKey'];

function getToken(body) {
  for (const container of [body, body?.data, body?.body]) {
    const field = tokenFields.find(key => isBearerToken(container?.[key]));
    if (field) return container[field];
  }
}

export class ApiSession {
  #config;
  #document;
  #documentVersion = 0;
  #nextDocumentVersion = 0;
  #load;
  #token;
  #refresh;
  #auth;
  #docsUrl;

  constructor(config) {
    this.#config = config;
    this.#auth = new ApiAuth(config.auth);
    if (config.docsUrl) this.#docsUrl = resolveDocsUrl(config.docsUrl, config.baseUrl);
  }

  async fetchDocument(explicitUrl, requestSignal) {
    const version = ++this.#nextDocumentVersion;
    const { baseUrl, timeoutMs } = this.#config;
    const urls = [];
    if (explicitUrl) {
      urls.push(resolveDocsUrl(explicitUrl, baseUrl));
    } else {
      if (this.#docsUrl) {
        urls.push(this.#docsUrl);
        if (!/\.(?:json|ya?ml)$/i.test(this.#docsUrl.pathname)) {
          const withExtension = new URL(this.#docsUrl);
          withExtension.pathname += '.json';
          urls.push(withExtension);
        }
      }
      if (baseUrl) urls.push(...commonDocsPaths.map(path => buildApiUrl(baseUrl, path)));
      if (!urls.length) throw new Error('Provide a documentation URL or configure API_BASE_URL');
    }

    const signal = requestSignal ?? AbortSignal.timeout(timeoutMs);
    let firstError;
    for (const candidate of new Set(urls.map(url => url.href))) {
      if (signal.aborted) break;
      try {
        const url = new URL(candidate);
        const headers = new Headers({ Accept: 'application/json, application/yaml, text/yaml, */*;q=0.1' });
        const approvedOrigin = baseUrl?.origin ?? this.#docsUrl?.origin;
        const plan = url.origin === approvedOrigin ? await this.#auth.materialize(this.#auth.plan(), signal) : [];
        applyCredentials(url, headers, plan);
        const { text, url: actualUrl } = await requestHttp(url, { signal, headers, followDocsRedirects: true });
        const document = new OpenApiDocument(parseDocument(text), actualUrl, baseUrl);
        if (version > this.#documentVersion) {
          this.#document = document;
          this.#documentVersion = version;
        }
        return { ...document.summary, docsUrl: reportUrl(actualUrl, plan).href };
      } catch (error) {
        firstError ??= error;
      }
    }

    if (signal.aborted) throw new Error('Documentation fetch timed out');
    if (explicitUrl) throw firstError;
    throw new Error(`Could not load Swagger/OpenAPI documentation: ${firstError.message}`);
  }

  async #getDocument(signal) {
    if (this.#document) return this.#document;
    if (!this.#config.baseUrl && !this.#docsUrl) {
      throw new Error('Swagger documentation not loaded. Call fetch_swagger_info first.');
    }
    this.#load ??= this.fetchDocument(undefined, signal).finally(() => { this.#load = undefined; });
    try {
      await this.#load;
    } catch (error) {
      if (!this.#document) throw error;
    }
    return this.#document;
  }

  async listEndpoints() {
    return (await this.#getDocument()).list();
  }

  async endpointDetails({ path, method }) {
    return (await this.#getDocument()).details(path, method);
  }

  async validateResponse({ path, method, statusCode, responseBody, contentType }) {
    return (await this.#getDocument()).validate(path, method, statusCode, responseBody, contentType);
  }

  #trustedDocument() {
    const origin = this.#document?.url.origin;
    if (origin && (origin === this.#config.baseUrl?.origin || origin === this.#docsUrl?.origin)) {
      return this.#document;
    }
  }

  async #send(method, url, headers, body, signal, plan = []) {
    if (body !== undefined && !headers.has('content-type')) headers.set('content-type', 'application/json');
    const { response, text } = await requestHttp(url, {
      method, headers, signal, body: body === undefined ? undefined : JSON.stringify(body),
    });
    let content = text;
    if (text && isJsonMediaType(response.headers.get('content-type') ?? '')) {
      try {
        content = JSON.parse(text);
      } catch {
        // Keep the response inspectable if a server labels malformed data as JSON.
      }
    }
    return {
      status: response.status, statusText: response.statusText,
      headers: Object.fromEntries(response.headers), body: content,
      requestUrl: reportUrl(url, plan).href, requestMethod: method,
    };
  }

  async #refreshToken(signal, previousToken, loginBody) {
    if (this.#token && this.#token !== previousToken) return this.#token;
    if (this.#refresh) return this.#refresh;
    const { baseUrl } = this.#config;
    this.#refresh = (async () => {
      try {
        if (!this.#document) await this.#getDocument(signal);
        const document = this.#trustedDocument();
        const login = document && loginPaths.find(path => document.findOperation(path, 'post')?.path === path);
        if (!login || signal.aborted) return undefined;
        const response = await this.#send('POST', buildApiUrl(baseUrl, login), new Headers({
          Accept: 'application/json',
        }), loginBody, signal);
        const token = response.status >= 200 && response.status < 300 ? getToken(response.body) : undefined;
        if (this.#token !== previousToken) return this.#token;
        if (token) this.#token = token;
        return token;
      } catch {
        return undefined;
      }
    })();
    try {
      return await this.#refresh;
    } finally {
      this.#refresh = undefined;
    }
  }

  async execute({ method, path, params, body, headers: inputHeaders = {} }) {
    method = method.toUpperCase();
    if (body !== undefined && ['GET', 'HEAD'].includes(method)) {
      throw new Error(`${method} requests cannot include a body`);
    }

    const { baseUrl, auth, timeoutMs } = this.#config;
    const url = buildApiUrl(baseUrl, path, params);
    const basePath = baseUrl.pathname.replace(/\/+$/, '');
    const route = url.pathname.slice(basePath.length) || '/';
    const login = auth.type === 'auto' && loginMethods.has(method) && loginPaths.includes(route.replace(/\/$/, ''));
    const headers = requestHeaders(inputHeaders);
    const customAuth = headers.has('authorization');
    if (!headers.has('accept')) headers.set('accept', 'application/json');

    const requirements = auth.type === 'auto' && !login ? this.#trustedDocument()?.security(route, method.toLowerCase()) : undefined;
    const publicRegistration = auth.type === 'auto' && requirements === undefined && registrationPath.test(route);
    const loginBody = this.#auth.legacyLogin;
    if (body === undefined && login && !customAuth) body = loginBody;
    const token = this.#token;
    const signal = AbortSignal.timeout(timeoutMs);
    const plan = login || publicRegistration ? [] :
      await this.#auth.materialize(this.#auth.plan(requirements, token, customAuth), signal);
    applyCredentials(url, headers, plan);
    const result = await this.#send(method, url, headers, body, signal, plan);
    if (login && result.status >= 200 && result.status < 300) {
      this.#token = getToken(result.body) ?? this.#token;
    }
    if (result.status !== 401 || !retriableMethods.has(method) || customAuth || publicRegistration) {
      return result;
    }

    const oauth = plan.find(credential => credential.oauth);
    const canRefreshLogin = loginBody && (requirements === undefined || plan.some(credential => credential.legacy));
    let refreshed;
    if (oauth) {
      refreshed = await this.#auth.refresh(oauth, signal).catch(() => undefined);
    } else if (canRefreshLogin) {
      const loginToken = await this.#refreshToken(signal, token, loginBody);
      if (loginToken) refreshed = `Bearer ${loginToken}`;
    }
    if (!refreshed || signal.aborted) return result;
    headers.set('Authorization', refreshed);
    return this.#send(method, url, headers, body, signal, plan);
  }
}
