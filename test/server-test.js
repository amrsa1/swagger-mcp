import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

const sourceEntry = fileURLToPath(new URL('../src/server.js', import.meta.url));
const packageEntry = process.env.SWAGGER_MCP_ENTRY && resolve(process.env.SWAGGER_MCP_ENTRY);
const packageInfo = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));

const response = schema => ({
  description: 'OK', content: { 'application/json': { schema } },
});
const operation = (schema, options = {}) => ({ responses: { 200: response(schema) }, ...options });
const document = (paths, options = {}) => ({
  openapi: '3.1.0', info: { title: 'Fixture API', version: '1.2.3' }, paths, ...options,
});

function json(res, body, status = 200, headers = {}) {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
}

async function fixture(t, routes) {
  const requests = [];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://fixture.test');
    const parts = [];
    for await (const chunk of req) parts.push(chunk);
    const request = { url, headers: req.headers, method: req.method, body: Buffer.concat(parts).toString() };
    requests.push(request);
    const handler = routes[url.pathname];
    if (handler) handler(request, res);
    else json(res, { error: 'missing' }, 404);
  });
  const ready = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  await ready;
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  return { origin: `http://127.0.0.1:${server.address().port}`, requests };
}

async function temporaryDirectory(t) {
  const cwd = await mkdtemp(join(tmpdir(), 'swagger-mcp-'));
  t.after(() => rm(cwd, { force: true, recursive: true }));
  return cwd;
}

async function connect(t, env = {}, cwd, mode = 'legacy') {
  cwd ??= await temporaryDirectory(t);
  const transport = new StdioClientTransport({
    command: packageEntry ?? process.execPath,
    args: packageEntry ? [] : [sourceEntry],
    cwd,
    env: { ...env, ...(process.env.NODE_V8_COVERAGE && { NODE_V8_COVERAGE: process.env.NODE_V8_COVERAGE }) },
    stderr: 'pipe',
  });
  let stderr = '';
  transport.stderr.on('data', data => { stderr += data; });
  const client = new Client({ name: 'integration-tests', version: '1.0.0' }, { versionNegotiation: { mode } });
  t.after(() => client.close());
  await client.connect(transport, { timeout: 5000 }).catch(error => {
    throw new Error(`MCP connection failed: ${error.message}\n${stderr}`);
  });
  return { client, stderr: () => stderr };
}

async function call(client, name, args) {
  const result = await client.callTool({ name, arguments: args }, { timeout: 5000 });
  assert.equal(result.content.length, 1);
  assert.equal(result.content[0].type, 'text');
  return result.isError ? { error: result.content[0].text } : JSON.parse(result.content[0].text);
}

const get = (client, path, extra = {}) => call(client, 'execute_api_request', { method: 'GET', path, ...extra });
const fetchDocs = (client, url) => call(client, 'fetch_swagger_info', url ? { url } : undefined);
const validate = (client, path, body, statusCode = 200, contentType) => call(client, 'validate_api_response', {
  method: 'get', path, statusCode, responseBody: body, ...(contentType && { contentType }),
});

test('negotiates MCP, reports the package version and advertises tool contracts', async t => {
  const { client, stderr } = await connect(t);
  assert.deepEqual(client.getServerVersion(), { name: 'swagger-mcp', version: packageInfo.version });
  assert.deepEqual(client.getServerCapabilities().tools, {});
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(tool => tool.name), [
    'fetch_swagger_info', 'list_endpoints', 'get_endpoint_details', 'execute_api_request', 'validate_api_response',
  ]);
  assert.equal(tools[1].annotations.readOnlyHint, true);
  assert.equal(tools[3].annotations.destructiveHint, true);
  assert.deepEqual(tools[4].inputSchema.required, ['path', 'method', 'statusCode', 'responseBody']);
  assert.equal(stderr(), '');
});

test('validates input at the protocol boundary and reports tool failure separately', async t => {
  const { client } = await connect(t);
  await assert.rejects(call(client, 'unknown', {}), error => error.code === -32602);
  await assert.rejects(call(client, 'get_endpoint_details', { path: '/' }), /required property 'method'/);
  await assert.rejects(get(client, '/', { headers: { Accept: false } }), /must be string/);
  await assert.rejects(validate(client, '/', {}, 200.5), /must be integer/);
  assert.match((await call(client, 'list_endpoints')).error, /fetch_swagger_info/);
  assert.match((await fetchDocs(client)).error, /documentation URL/);
  assert.match((await get(client, '/')).error, /API_BASE_URL is required/);
  assert.match((await get(client, '/', { body: false })).error, /cannot include a body/);
});

test('loads YAML on demand, follows local documentation redirects and preserves configured path prefixes', async t => {
  const api = await fixture(t, {
    '/v1/docs': (_, res) => res.writeHead(308, { location: 'spec.yaml' }).end(),
    '/v1/spec.yaml': (_, res) => res.writeHead(200, { 'content-type': 'text/yaml' }).end(
      'openapi: 3.0.3\ninfo: { title: YAML API, version: "2.0" }\npaths:\n  /items:\n    get:\n      summary: Read items\n      responses:\n        "200": { description: OK }\n',
    ),
  });
  const { client } = await connect(t, { API_BASE_URL: `${api.origin}/v1/`, API_DOCS_URL: '/docs' });
  assert.equal(api.requests.length, 0);
  assert.deepEqual(await call(client, 'list_endpoints'), [
    { path: '/items', method: 'GET', summary: 'Read items', operationId: '', tags: [] },
  ]);
  const summary = await fetchDocs(client);
  assert.equal(summary.title, 'YAML API');
  assert.equal(summary.swaggerVersion, '3.0.3');
  assert.equal(summary.docsUrl, `${api.origin}/v1/spec.yaml`);
  assert.equal(summary.pathCount, 1);
});

test('discovers a valid spec after an HTML UI and a configured URL fail', async t => {
  const api = await fixture(t, {
    '/api-docs': (_, res) => res.writeHead(200, { 'content-type': 'text/html' }).end('<html>UI</html>'),
    '/openapi.json': (_, res) => json(res, document({})),
  });
  const { client } = await connect(t, { API_BASE_URL: api.origin, API_DOCS_URL: '/missing' });
  assert.equal((await fetchDocs(client)).docsUrl, `${api.origin}/openapi.json`);
  assert.ok(api.requests.some(({ url }) => url.pathname === '/missing.json'));
  assert.ok(api.requests.some(({ url }) => url.pathname === '/api-docs'));
});

test('tries a JSON extension before discovery and preserves the URL query', async t => {
  const api = await fixture(t, {
    '/docs.json': (req, res) => req.url.searchParams.get('format') === 'full'
      ? json(res, document({})) : res.writeHead(400).end(),
  });
  const { client } = await connect(t, { API_BASE_URL: api.origin, API_DOCS_URL: '/docs?format=full' });
  assert.equal((await fetchDocs(client)).docsUrl, `${api.origin}/docs.json?format=full`);
  assert.deepEqual(api.requests.map(({ url }) => url.pathname), ['/docs', '/docs.json']);
});

test('allows an explicit spec override and keeps the previous document after a failed reload', async t => {
  const api = await fixture(t, {
    '/configured': (_, res) => json(res, document({ '/a': { get: operation(true) } })),
    '/alternate': (_, res) => json(res, document({ '/b': { post: operation(true) } })),
    '/invalid': (_, res) => json(res, { openapi: '3.1.0', paths: null }),
  });
  const { client } = await connect(t, { API_BASE_URL: api.origin, API_DOCS_URL: '/configured' });
  assert.equal((await fetchDocs(client)).docsUrl, `${api.origin}/configured`);
  assert.equal((await fetchDocs(client, '/alternate')).docsUrl, `${api.origin}/alternate`);
  assert.match((await fetchDocs(client, '/invalid')).error, /valid paths object/);
  assert.deepEqual((await call(client, 'list_endpoints')).map(endpoint => endpoint.path), ['/b']);
});

test('handles concurrent documentation loads without replacing the latest successful selection', async t => {
  let completeSlow;
  let receivedSlow;
  const slowReceived = new Promise(resolve => { receivedSlow = resolve; });
  const api = await fixture(t, {
    '/slow': (_, res) => {
      completeSlow = () => json(res, document({ '/older': { get: operation(true) } }));
      receivedSlow();
    },
    '/fast': (_, res) => json(res, document({ '/newer': { get: operation(true) } })),
  });
  const { client } = await connect(t, { API_BASE_URL: api.origin });
  const pending = fetchDocs(client, '/slow');
  await slowReceived;
  try {
    assert.equal((await fetchDocs(client, '/fast')).docsUrl, `${api.origin}/fast`);
  } finally {
    completeSlow();
  }
  assert.equal((await pending).docsUrl, `${api.origin}/slow`);
  assert.deepEqual((await call(client, 'list_endpoints')).map(endpoint => endpoint.path), ['/newer']);
});

test('shares the initial documentation load across concurrent metadata calls', async t => {
  const api = await fixture(t, {
    '/spec': (_, res) => json(res, document({ '/items': { get: operation(true) } })),
  });
  const { client } = await connect(t, { API_BASE_URL: api.origin, API_DOCS_URL: '/spec' });
  const [list, details] = await Promise.all([
    call(client, 'list_endpoints'),
    call(client, 'get_endpoint_details', { path: '/items', method: 'GET' }),
  ]);
  assert.equal(list.length, 1);
  assert.equal(details.responses['200'].schema, true);
  assert.equal(api.requests.length, 1);
});

test('merges path and operation parameters, resolves component objects and inspects media types', async t => {
  const info = document({
    '/items/{id}': {
      $ref: '#/components/pathItems/Item',
    },
  }, {
    components: {
      pathItems: { Item: {
        parameters: [
          { $ref: '#/components/parameters/Id' },
          { in: 'query', name: 'limit', description: 'original' },
        ],
        get: operation(true, {
          parameters: [{ in: 'query', name: 'limit', description: 'override' }],
          requestBody: { $ref: '#/components/requestBodies/Item' },
          responses: { 200: { $ref: '#/components/responses/Item' } },
        }),
        trace: operation(true),
      } },
      parameters: { Id: { in: 'path', name: 'id', required: true, schema: { type: 'string' } } },
      requestBodies: { Item: { content: { 'text/plain': { schema: { type: 'string' } } } } },
      responses: { Item: {
        description: 'OK',
        content: { 'application/vnd.example+json': { schema: { type: 'boolean' }, example: false } },
      } },
    },
  });
  const api = await fixture(t, { '/spec': (_, res) => json(res, info) });
  const { client } = await connect(t, { API_DOCS_URL: `${api.origin}/spec` });
  assert.deepEqual((await call(client, 'list_endpoints')).map(endpoint => endpoint.method), ['GET', 'TRACE']);
  const details = await call(client, 'get_endpoint_details', { path: '/items/42', method: 'gEt' });
  assert.deepEqual(details.parameters.map(({ name, description }) => [name, description]), [
    ['id', undefined], ['limit', 'override'],
  ]);
  assert.deepEqual(details.consumes, ['text/plain']);
  assert.deepEqual(details.produces, ['application/vnd.example+json']);
  assert.deepEqual(details.responses['200'].schema, { type: 'boolean' });
  assert.equal(details.responses['200'].examples, false);
  assert.match((await call(client, 'get_endpoint_details', { path: '/items/42', method: 'POST' })).error, /not found/);
});

test('prefers concrete paths and matches multiple placeholders in one path segment', async t => {
  const api = await fixture(t, {
    '/spec': (_, res) => json(res, document({
      '/files/{name}.{ext}': { get: operation(true, { summary: 'file' }) },
      '/files/current.txt': { post: operation(true) },
      '/files/{name}': { get: operation(true, { summary: 'name' }) },
    })),
  });
  const { client } = await connect(t, { API_DOCS_URL: `${api.origin}/spec` });
  const details = path => call(client, 'get_endpoint_details', { path, method: 'GET' });
  assert.equal((await details('/files/report.pdf')).summary, 'file');
  assert.equal((await details('/files/report')).summary, 'name');
  assert.match((await details('/files/current.txt')).error, /not found/);
});

test('validates Swagger 2.0 references, required properties, formats and exclusive bounds', async t => {
  const api = await fixture(t, {
    '/spec': (_, res) => json(res, {
      swagger: '2.0',
      info: { title: 'Swagger', version: '1' },
      produces: ['application/json'],
      paths: { '/legacy': { get: { responses: { 200: { schema: { $ref: '#/definitions/Record' } } } } } },
      definitions: {
        Record: {
          type: 'object',
          required: ['name', 'count'],
          properties: {
            name: { type: 'string', minLength: 2 },
            count: { type: 'number', minimum: 0, exclusiveMinimum: true },
            date: { type: 'string', format: 'date' },
          },
        },
      },
    }),
  });
  const { client } = await connect(t, { API_DOCS_URL: `${api.origin}/spec` });
  assert.equal((await validate(client, '/legacy', { name: 'AB', count: 1, date: '2024-02-29' })).valid, true);
  const failure = await validate(client, '/legacy', { name: 'A', count: 0, date: '2025-02-29' });
  assert.equal(failure.valid, false);
  assert.deepEqual(failure.errors.map(error => error.split(' ')[0]), ['/name', '/count', '/date']);
  assert.equal((await validate(client, '/legacy', [])).valid, false);
  assert.equal((await validate(client, '/legacy', null)).valid, false);
});

test('validates OpenAPI 3.0 status ranges, default status, nullable values and write-only fields', async t => {
  const api = await fixture(t, {
    '/spec': (_, res) => json(res, document({
      '/status': { get: { responses: {
        201: response({ type: 'number' }),
        '2XX': response({
          type: 'object', required: ['id', 'password'],
          properties: {
            id: { type: 'integer', nullable: true },
            password: { type: 'string', writeOnly: true },
          },
        }),
        default: { description: 'Unspecified shape' },
      } } },
      '/exact': { get: operation({ type: 'boolean' }) },
    }, { openapi: '3.0.3' })),
  });
  const { client } = await connect(t, { API_DOCS_URL: `${api.origin}/spec` });
  assert.equal((await validate(client, '/status', { id: null }, 202)).valid, true);
  assert.equal((await validate(client, '/status', { id: '42' }, 202)).valid, false);
  assert.equal((await validate(client, '/status', 10, 201)).valid, true);
  assert.equal((await validate(client, '/status', { id: 8 }, 201)).valid, false);
  assert.equal((await validate(client, '/status', false, 500)).valid, true);
  assert.equal((await validate(client, '/exact', false)).valid, true);
  assert.match((await validate(client, '/exact', false, 204)).errors[0], /No response documented/);
});

test('supports OpenAPI 3.1 recursive refs, local definitions, booleans and media selection', async t => {
  const api = await fixture(t, {
    '/spec': (_, res) => json(res, document({
      '/recursive': { get: operation({ $ref: '#/components/schemas/Node' }) },
      '/resource': { get: operation({ $ref: '#/components/schemas/Resource' }) },
      '/none': { get: operation(false) },
      '/local': { get: operation({ $defs: { word: { const: '42' } }, $ref: '#/$defs/word' }) },
      '/named': { get: operation({
        $defs: { __swaggerMcpReferences: { type: 'string' } },
        allOf: [{ $ref: '#/components/schemas/Word~1Number' }, { $ref: '#/$defs/__swaggerMcpReferences' }],
      }) },
      '/media': { get: { responses: { 200: { description: 'Format', content: {
        'application/json': { schema: { type: 'number' } },
        'text/*': { schema: { type: 'string' } },
        'text/html': { schema: { const: '<p>Hello</p>' } },
      } } } } },
    }, {
      components: { schemas: {
        Node: {
          type: 'object', required: ['name'], additionalProperties: false,
          properties: {
            name: { type: 'string' },
            child: { anyOf: [{ $ref: '#/components/schemas/Node' }, { type: 'null' }] },
          },
        },
        Resource: {
          $id: 'https://schema.example.test/resource',
          $defs: { word: { const: 'hello' } },
          $ref: '#/$defs/word',
        },
        'Word/Number': { enum: ['42', 42] },
      } },
    })),
  });
  const { client } = await connect(t, { API_DOCS_URL: `${api.origin}/spec` });
  assert.equal((await validate(client, '/recursive', { name: 'first', child: { name: 'second', child: null } })).valid, true);
  assert.equal((await validate(client, '/recursive', { name: 'first', child: { name: 7 } })).valid, false);
  const resourceResult = await validate(client, '/resource', 'hello');
  assert.equal(resourceResult.valid, true, resourceResult.error);
  assert.equal((await validate(client, '/resource', 'other')).valid, false);
  assert.equal((await validate(client, '/none', null)).valid, false);
  assert.equal((await validate(client, '/local', '42')).valid, true);
  assert.equal((await validate(client, '/local', 42)).valid, false);
  assert.equal((await validate(client, '/named', '42')).valid, true);
  assert.equal((await validate(client, '/named', 42)).valid, false);
  assert.equal((await validate(client, '/media', 42)).valid, true);
  assert.equal((await validate(client, '/media', '42', 200, 'text/plain; charset=utf-8')).valid, true);
  assert.equal((await validate(client, '/media', '42', 200, 'text/html')).valid, false);
  assert.match((await validate(client, '/media', null, 200, 'image/png')).errors[0], /No response content/);
});

test('reports unusable references without loading additional URL resources', async t => {
  const api = await fixture(t, {
    '/spec': (_, res) => json(res, document({
      '/missing': { get: operation({ $ref: '#/components/schemas/Missing' }) },
      '/remote': { get: operation({ $ref: 'https://example.test/schema.json' }) },
    })),
  });
  const { client } = await connect(t, { API_DOCS_URL: `${api.origin}/spec` });
  assert.match((await validate(client, '/missing', {})).error, /Unresolved schema reference/);
  assert.match((await validate(client, '/remote', {})).error, /Only local schema references/);
  assert.equal(api.requests.length, 1);
});

test('sends method, query arrays and JSON values through the configured base URL', async t => {
  const api = await fixture(t, {
    '/v1/items': (req, res) => json(res, {
      method: req.method,
      query: [...req.url.searchParams],
      payload: req.body ? JSON.parse(req.body) : undefined,
      type: req.headers['content-type'],
      accept: req.headers.accept,
    }, 201, { 'content-type': 'application/vnd.example+json; charset=UTF-8' }),
  });
  const { client } = await connect(t, { API_BASE_URL: `${api.origin}/v1/` });
  const result = await call(client, 'execute_api_request', {
    method: 'pAtCh', path: 'items?sort=old', body: 0,
    params: { filter: ['a b', 'x&y'], active: false, value: null },
    headers: { Accept: 'application/vnd.example+json' },
  });
  assert.equal(result.status, 201);
  assert.equal(result.requestMethod, 'PATCH');
  assert.match(result.requestUrl, /\/v1\/items\?sort=old/);
  assert.deepEqual(result.body, {
    method: 'PATCH',
    query: [['sort', 'old'], ['filter', 'a b'], ['filter', 'x&y'], ['active', 'false'], ['value', 'null']],
    payload: 0, type: 'application/json', accept: 'application/vnd.example+json',
  });
  const deletion = await call(client, 'execute_api_request', { method: 'DELETE', path: 'items', body: null });
  assert.equal(deletion.body.payload, null);
  const absolute = await get(client, `${api.origin}/v1/items`);
  assert.equal(absolute.status, 201);
});

test('keeps error statuses, empty bodies, text and invalid JSON inspectable', async t => {
  const api = await fixture(t, {
    '/empty': (_, res) => res.writeHead(204).end(),
    '/invalid': (_, res) => res.writeHead(200, { 'content-type': 'application/json' }).end('invalid JSON'),
    '/text': (_, res) => res.writeHead(422, { 'content-type': 'text/plain', 'x-fixture': 'status' }).end('Invalid input'),
    '/failure': (_, res) => json(res, { error: 'Unavailable' }, 503),
  });
  const { client } = await connect(t, { API_BASE_URL: api.origin });
  const empty = await get(client, '/empty');
  assert.equal(empty.status, 204);
  assert.equal(empty.body, '');
  assert.equal((await get(client, '/invalid')).body, 'invalid JSON');
  const text = await get(client, '/text');
  assert.equal(text.status, 422);
  assert.equal(text.body, 'Invalid input');
  assert.equal(text.headers['x-fixture'], 'status');
  assert.deepEqual((await get(client, '/failure')).body, { error: 'Unavailable' });
});

test('uses Bearer or Basic defaults and honors custom authorization regardless of header casing', async t => {
  const api = await fixture(t, {
    '/items': (req, res) => json(res, { auth: req.headers.authorization }),
  });
  const vars = { API_BASE_URL: api.origin };
  const key = await connect(t, { ...vars, API_KEY: 'fixture-key' });
  assert.equal((await get(key.client, '/items')).body.auth, 'Bearer fixture-key');
  assert.equal((await get(key.client, '/items', { headers: { authorization: 'Bearer custom' } })).body.auth, 'Bearer custom');
  assert.equal(key.stderr(), '');
  const basic = await connect(t, { ...vars, API_USERNAME: 'fixture-user', API_PASSWORD: 'fixture-password' });
  assert.equal((await get(basic.client, '/items')).body.auth,
    `Basic ${Buffer.from('fixture-user:fixture-password').toString('base64')}`);
  assert.equal(basic.stderr(), '');
});

test('applies declared Swagger header, OpenAPI query and cookie auth and anonymous overrides', async t => {
  const reflected = (req, res) => json(res, {
    key: req.headers['x-key'], query: req.url.searchParams.get('access'), cookie: req.headers.cookie,
    authorization: req.headers.authorization,
  });
  const api = await fixture(t, {
    '/spec': (_, res) => json(res, document({
      '/cookie': { get: operation(true, { security: [{ Missing: [], Header: [] }, { Cookie: [], SecondCookie: [] }] }) },
      '/query': { get: operation(true, { security: [{ Query: [] }] }) },
      '/anonymous': { get: operation(true, { security: [] }) },
      '/optional': { get: operation(true, { security: [{}, { Query: [] }] }) },
    }, {
      security: [{ Header: [] }],
      components: { securitySchemes: {
        Header: { type: 'apiKey', in: 'header', name: 'X-Key' },
        Query: { type: 'apiKey', in: 'query', name: 'access' },
        Cookie: { type: 'apiKey', in: 'cookie', name: 'session' },
        SecondCookie: { type: 'apiKey', in: 'cookie', name: 'second' },
      } },
    })),
    '/legacy': (_, res) => json(res, {
      swagger: '2.0', paths: { '/header': { get: operation(true) } },
      security: [{ Header: [] }], securityDefinitions: { Header: { type: 'apiKey', in: 'header', name: 'X-Key' } },
    }),
    '/header': reflected,
    '/query': reflected,
    '/cookie': reflected,
    '/anonymous': reflected,
    '/optional': reflected,
  });
  const { client } = await connect(t, { API_BASE_URL: api.origin, API_KEY: 'fixture key' });
  assert.equal((await fetchDocs(client, '/legacy')).swaggerVersion, '2.0');
  assert.deepEqual((await get(client, '/header')).body, { key: 'fixture key', query: null });
  assert.deepEqual((await get(client, '/header', { headers: { 'x-key': 'manual' } })).body, { key: 'manual', query: null });
  assert.equal((await fetchDocs(client, '/spec')).swaggerVersion, '3.1.0');
  assert.deepEqual((await get(client, '/cookie')).body, { cookie: 'session=fixture%20key; second=fixture%20key', query: null });
  const query = await get(client, '/query', { params: { other: [1, 2] } });
  assert.equal(query.body.query, 'fixture key');
  assert.equal(new URL(query.requestUrl).searchParams.get('access'), '[redacted]');
  assert.deepEqual(new URL(query.requestUrl).searchParams.getAll('other'), ['1', '2']);
  assert.equal((await get(client, '/query', { params: { access: 'manual' } })).body.query, 'manual');
  assert.deepEqual((await get(client, '/anonymous')).body, { query: null });
  assert.deepEqual((await get(client, '/optional')).body, { query: null });
});

test('shares login refresh across simultaneous reads and caches the returned token', async t => {
  let loginPayload;
  const api = await fixture(t, {
    '/spec': (_, res) => json(res, document({
      '/protected': { get: operation(true) },
      '/auth/login': { post: operation(true) },
    })),
    '/protected': (req, res) => req.headers.authorization === 'Bearer new-token'
      ? json(res, { authorized: true }) : json(res, { authorized: false }, 401),
    '/auth/login': (req, res) => {
      loginPayload = JSON.parse(req.body);
      setTimeout(() => json(res, { data: { access_token: 'new-token' } }), 30);
    },
  });
  const { client, stderr } = await connect(t, {
    API_BASE_URL: api.origin, API_DOCS_URL: '/spec',
    API_KEY: 'previous-token', API_USERNAME: 'name', API_PASSWORD: 'password',
  });
  const [first, second] = await Promise.all([get(client, '/protected'), get(client, '/protected')]);
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  assert.equal((await get(client, '/protected')).status, 200);
  assert.deepEqual(loginPayload, { username: 'name', password: 'password' });
  assert.equal(api.requests.filter(req => req.url.pathname === '/auth/login').length, 1);
  assert.equal(api.requests.filter(req => req.url.pathname === '/spec').length, 1);
  assert.equal(stderr(), '');
});

test('returns an original 401 when refresh fails and never replays write requests', async t => {
  const api = await fixture(t, {
    '/spec': (_, res) => json(res, document({ '/auth/login': { post: operation(true) } })),
    '/auth/login': (_, res) => json(res, { message: 'login failed' }, 401),
    '/protected': (_, res) => json(res, { message: 'protected' }, 401),
  });
  const { client } = await connect(t, { API_BASE_URL: api.origin, API_USERNAME: 'name', API_PASSWORD: 'password' });
  await fetchDocs(client, '/spec');
  assert.equal((await call(client, 'execute_api_request', { method: 'POST', path: '/protected' })).status, 401);
  assert.equal(api.requests.length, 2);
  assert.deepEqual((await get(client, '/protected')).body, { message: 'protected' });
  assert.equal(api.requests.filter(req => req.url.pathname === '/auth/login').length, 1);
  assert.equal(api.requests.filter(req => req.url.pathname === '/protected').length, 2);
});

test('hydrates an explicit login and leaves registration payloads under caller control', async t => {
  const api = await fixture(t, {
    '/auth/login': (req, res) => json(res, { token: 'new-key', payload: JSON.parse(req.body) }),
    '/auth/register': (req, res) => json(res, { payload: req.body, auth: req.headers.authorization }),
    '/records': (req, res) => json(res, { auth: req.headers.authorization }),
  });
  const { client } = await connect(t, { API_BASE_URL: api.origin, API_USERNAME: 'name', API_PASSWORD: 'password' });
  const post = (path, body) => call(client, 'execute_api_request', { method: 'POST', path, body });
  assert.deepEqual((await post('/auth/login')).body.payload, { username: 'name', password: 'password' });
  assert.deepEqual((await post('/auth/login', { custom: true })).body.payload, { custom: true });
  assert.deepEqual((await post('/auth/register')).body, { payload: '' });
  assert.equal((await get(client, '/records')).body.auth, 'Bearer new-key');
});

test('does not send API credentials to documentation on another origin', async t => {
  const docs = await fixture(t, {
    '/spec': (_, res) => json(res, document({}, { security: [] })),
  });
  const api = await fixture(t, {
    '/items': (req, res) => json(res, { auth: req.headers.authorization }),
    '/redirect': (_, res) => res.writeHead(302, { location: `${docs.origin}/spec` }).end(),
  });
  const { client } = await connect(t, { API_BASE_URL: api.origin, API_KEY: 'fixture-key' });
  assert.equal((await fetchDocs(client, `${docs.origin}/spec`)).title, 'Fixture API');
  assert.equal(docs.requests[0].headers.authorization, undefined);
  assert.equal((await get(client, '/items')).body.auth, 'Bearer fixture-key');
  assert.match((await fetchDocs(client, '/redirect')).error, /changed origin/);
  assert.equal(docs.requests.length, 1);
  assert.equal((await get(client, '/redirect')).status, 302);
  assert.equal(docs.requests.length, 1);
});

test('enforces the configured API destination and leaves redirect responses with the caller', async t => {
  const other = await fixture(t, {});
  const api = await fixture(t, {
    '/v1/moved': (_, res) => res.writeHead(307, { location: `${other.origin}/next` }).end(),
  });
  const { client } = await connect(t, { API_BASE_URL: `${api.origin}/v1` });
  assert.match((await get(client, `${other.origin}/next`)).error, /within API_BASE_URL/);
  assert.match((await get(client, `${api.origin}/other`)).error, /within API_BASE_URL/);
  assert.match((await get(client, '/items#summary')).error, /URL fragment/);
  const moved = await get(client, '/moved');
  assert.equal(moved.status, 307);
  assert.equal(moved.headers.location, `${other.origin}/next`);
  assert.equal(other.requests.length, 0);
});

test('bounds slow and oversized response bodies and reports connection failures', async t => {
  const api = await fixture(t, {
    '/slow': (_, res) => {
      res.writeHead(200);
      res.write('started');
    },
    '/large': (_, res) => res.end('x'.repeat(5 * 1024 * 1024 + 1)),
  });
  const { client } = await connect(t, { API_BASE_URL: api.origin, API_TIMEOUT_MS: '500' });
  assert.match((await get(client, '/slow')).error, /timed out/);
  assert.match((await get(client, '/large')).error, /exceeded 5 MiB/);
  assert.match((await fetchDocs(client, '/slow')).error, /Documentation fetch timed out/);
  const unreachable = await connect(t, { API_BASE_URL: 'http://127.0.0.1:0' });
  assert.match((await get(unreachable.client, '/')).error, /could not connect/);
});

test('finds supported editor config shapes and gives the environment configuration precedence', async t => {
  const api = await fixture(t, {
    '/items': (req, res) => json(res, { auth: req.headers.authorization }),
    '/doc': (_, res) => json(res, document({})),
  });
  const cwd = await temporaryDirectory(t);
  await mkdir(join(cwd, '.vscode'));
  await mkdir(join(cwd, '.cursor'));
  await writeFile(join(cwd, '.vscode', 'mcp.json'), JSON.stringify({ servers: { unrelated: { env: {} } } }));
  await writeFile(join(cwd, '.cursor', 'mcp.json'), JSON.stringify({
    mcpServers: { 'swagger-mcp': { env: { API_BASE_URL: api.origin, API_KEY: 'from-file' } } },
  }));
  const file = await connect(t, {}, cwd);
  assert.deepEqual((await get(file.client, '/items')).body, { auth: 'Bearer from-file' });
  const env = await connect(t, { API_BASE_URL: api.origin }, cwd);
  assert.deepEqual((await get(env.client, '/items')).body, {});

  await writeFile(join(cwd, '.env'), `API_BASE_URL=${api.origin}\nAPI_DOCS_URL=/doc\nAPI_KEY=dotenv\n`);
  const dotEnv = await connect(t, { API_KEY: 'env-over-dotenv' }, cwd);
  assert.equal((await fetchDocs(dotEnv.client)).title, 'Fixture API');
  assert.deepEqual((await get(dotEnv.client, '/items')).body, { auth: 'Bearer env-over-dotenv' });
});

test('reads VS Code servers after skipping malformed candidate files', async t => {
  const api = await fixture(t, { '/spec': (_, res) => json(res, document({})) });
  const cwd = await temporaryDirectory(t);
  await mkdir(join(cwd, '.vscode'));
  await writeFile(join(cwd, '.vscode', 'mcp.json'), '{invalid');
  await writeFile(join(cwd, 'mcp.json'), JSON.stringify({
    servers: { 'swagger-mcp': { env: { API_DOCS_URL: `${api.origin}/spec` } } },
  }));
  const { client, stderr } = await connect(t, {}, cwd);
  assert.equal((await fetchDocs(client)).title, 'Fixture API');
  assert.match(stderr(), /Unable to read MCP configuration from \.vscode\/mcp\.json/);
});

test('reports configuration errors at startup', async t => {
  await assert.rejects(connect(t, { API_BASE_URL: 'ftp://example.test' }), /API_BASE_URL must be an HTTP/);
  await assert.rejects(connect(t, { API_BASE_URL: 'http://example.test/?format=all' }), /must not include a query/);
  await assert.rejects(connect(t, { API_TIMEOUT_MS: '-1' }), /must be an integer/);
});

test('serves the modern MCP stdio protocol alongside the legacy protocol', async t => {
  const { client } = await connect(t, {}, undefined, { pin: '2026-07-28' });
  assert.equal(client.getProtocolEra(), 'modern');
  assert.equal((await client.listTools()).tools.length, 5);
  assert.match((await call(client, 'list_endpoints')).error, /fetch_swagger_info/);
});

test('selects explicit anonymous, Bearer, Basic, and header/query/cookie API-key authentication', async t => {
  const api = await fixture(t, {
    '/echo': (req, res) => json(res, {
      authorization: req.headers.authorization,
      headerKey: req.headers['x-api-key'],
      queryKey: req.url.searchParams.get('access'),
      cookie: req.headers.cookie,
    }),
    '/spec': (_, res) => json(res, document({})),
  });
  const base = { API_BASE_URL: api.origin };
  const echo = async (env, headers) => {
    const { client } = await connect(t, { ...base, ...env });
    return get(client, '/echo', { headers });
  };

  assert.deepEqual((await echo({ API_AUTH_TYPE: 'none', API_KEY: 'unused' })).body, { queryKey: null });
  assert.equal((await echo({ API_AUTH_TYPE: 'bearer', API_BEARER_TOKEN: 'bearer-fixture', API_KEY: 'unrelated' })).body.authorization,
    'Bearer bearer-fixture');
  assert.equal((await echo({ API_AUTH_TYPE: 'basic', API_USERNAME: 'dev', API_PASSWORD: 'pass' })).body.authorization,
    `Basic ${Buffer.from('dev:pass').toString('base64')}`);
  assert.equal((await echo({ API_AUTH_TYPE: 'api-key', API_KEY: 'header-fixture' })).body.headerKey, 'header-fixture');
  assert.equal((await echo({ API_AUTH_TYPE: 'api-key', API_KEY: 'cookie-fixture', API_KEY_IN: 'cookie', API_KEY_NAME: 'session' },
    { Cookie: 'locale=en' })).body.cookie, 'locale=en; session=cookie-fixture');

  const { client } = await connect(t, {
    ...base, API_AUTH_TYPE: 'api-key', API_KEY: 'query-fixture', API_KEY_IN: 'query', API_KEY_NAME: 'access',
  });
  const query = await get(client, '/echo');
  assert.equal(query.body.queryKey, 'query-fixture');
  assert.equal(new URL(query.requestUrl).searchParams.get('access'), '[redacted]');
  const documentation = await fetchDocs(client, '/spec');
  assert.equal(api.requests.at(-1).url.searchParams.get('access'), 'query-fixture');
  assert.equal(new URL(documentation.docsUrl).searchParams.get('access'), '[redacted]');
});

test('binds distinct credentials to OpenAPI schemes and resolves AND, OR and caller overrides', async t => {
  const echo = (req, res) => json(res, {
    authorization: req.headers.authorization,
    tenant: req.headers['x-tenant-key'],
    service: req.headers['x-service-key'],
  });
  const api = await fixture(t, {
    '/spec': (_, res) => json(res, document({
      '/compound': { get: operation(true, { security: [{ Tenant: [], Member: [] }] }) },
      '/fallback': { get: operation(true, { security: [{ Unknown: [] }, { Service: [] }] }) },
      '/conflict': { get: operation(true, { security: [{ Admin: [], Member: [] }, { Service: [] }] }) },
      '/admin': { get: operation(true, { security: [{ Admin: [] }] }) },
      '/public': { get: operation(true, { security: [] }) },
    }, {
      components: { securitySchemes: {
        Tenant: { type: 'apiKey', in: 'header', name: 'X-Tenant-Key' },
        Service: { type: 'apiKey', in: 'header', name: 'X-Service-Key' },
        Member: { type: 'http', scheme: 'bearer' },
        Admin: { type: 'http', scheme: 'basic' },
      } },
    })),
    '/compound': echo, '/fallback': echo, '/conflict': echo, '/admin': echo, '/public': echo,
  });
  const { client } = await connect(t, {
    API_BASE_URL: api.origin,
    TENANT_TEST_KEY: 'tenant-key', SERVICE_TEST_KEY: 'service-key', MEMBER_TEST_TOKEN: 'member-token',
    ADMIN_TEST_NAME: 'administrator', ADMIN_TEST_PASSWORD: 'pass',
    API_AUTH_SCHEMES: JSON.stringify({
      Tenant: { key: 'TENANT_TEST_KEY' }, Service: { key: 'SERVICE_TEST_KEY' },
      Member: { token: 'MEMBER_TEST_TOKEN' },
      Admin: { username: 'ADMIN_TEST_NAME', password: 'ADMIN_TEST_PASSWORD' },
    }),
  });
  assert.equal((await fetchDocs(client, '/spec')).title, 'Fixture API');
  assert.deepEqual((await get(client, '/compound')).body, { authorization: 'Bearer member-token', tenant: 'tenant-key' });
  assert.deepEqual((await get(client, '/compound', { headers: { authorization: 'Bearer manual' } })).body,
    { authorization: 'Bearer manual', tenant: 'tenant-key' });
  assert.deepEqual((await get(client, '/fallback')).body, { service: 'service-key' });
  assert.deepEqual((await get(client, '/conflict')).body, { service: 'service-key' });
  assert.deepEqual((await get(client, '/admin')).body,
    { authorization: `Basic ${Buffer.from('administrator:pass').toString('base64')}` });
  assert.deepEqual((await get(client, '/public')).body, {});
});

test('uses OAuth client credentials, deduplicates exchanges and refreshes once after a read receives 401', async t => {
  let exchanges = 0;
  const issuer = await fixture(t, {
    '/oauth/token': (req, res) => {
      const expected = `Basic ${Buffer.from('worker%3A1:test+secret').toString('base64')}`;
      const form = new URLSearchParams(req.body);
      if (req.method !== 'POST' || req.headers.authorization !== expected ||
          form.get('scope') !== 'orders:read' || form.get('grant_type') !== 'client_credentials') {
        return json(res, { error: 'invalid_client' }, 401);
      }
      const token = `fixture-token-${++exchanges}`;
      setTimeout(() => json(res, { access_token: token, token_type: 'Bearer', expires_in: 60 }), 25);
    },
  });
  const api = await fixture(t, {
    '/orders': (req, res) => req.headers.authorization === 'Bearer fixture-token-2'
      ? json(res, { authorized: true }) : json(res, { authorized: false }, 401),
    '/write': (_, res) => json(res, { unauthorized: true }, 401),
  });
  const { client, stderr } = await connect(t, {
    API_BASE_URL: api.origin, API_AUTH_TYPE: 'oauth2-client-credentials',
    OAUTH_TOKEN_URL: `${issuer.origin}/oauth/token`, OAUTH_CLIENT_ID: 'worker:1',
    OAUTH_CLIENT_SECRET: 'test secret', OAUTH_SCOPE: 'orders:read',
  });
  assert.deepEqual((await Promise.all([get(client, '/orders'), get(client, '/orders')])).map(item => item.status), [200, 200]);
  assert.equal((await get(client, '/orders')).status, 200);
  assert.equal((await call(client, 'execute_api_request', { method: 'POST', path: '/write' })).status, 401);
  assert.equal(issuer.requests.length, 2);
  assert.equal(api.requests.filter(req => req.url.pathname === '/write').length, 1);
  assert.equal(stderr(), '');
});

test('uses the configured OAuth endpoint, posts client credentials and renews expired tokens', async t => {
  let tokenCount = 0;
  const issuer = await fixture(t, {
    '/approved': (req, res) => {
      const form = new URLSearchParams(req.body);
      if (req.headers.authorization || form.get('client_id') !== 'worker' || form.get('client_secret') !== 'test-secret') {
        return json(res, { error: 'invalid_client' }, 401);
      }
      json(res, { access_token: `approved-token-${++tokenCount}`, token_type: 'bearer', expires_in: 0 });
    },
  });
  const api = await fixture(t, {
    '/spec': (_, res) => json(res, document({
      '/items': { get: operation(true, { security: [{ Service: [] }] }) },
    }, {
      components: { securitySchemes: {
        Service: { type: 'oauth2', flows: { clientCredentials: { tokenUrl: `${issuer.origin}/document-defined`, scopes: {} } } },
      } },
    })),
    '/items': (req, res) => json(res, { authorization: req.headers.authorization }),
  });
  const { client } = await connect(t, {
    API_BASE_URL: api.origin, API_KEY: 'legacy-default',
    OAUTH_TOKEN_URL: `${issuer.origin}/approved`, OAUTH_CLIENT_ID: 'worker',
    OAUTH_CLIENT_SECRET: 'test-secret', OAUTH_CLIENT_AUTH: 'client_secret_post',
  });
  assert.equal((await fetchDocs(client, '/spec')).title, 'Fixture API');
  assert.equal((await get(client, '/items')).body.authorization, 'Bearer approved-token-1');
  assert.equal((await get(client, '/items')).body.authorization, 'Bearer approved-token-2');
  assert.deepEqual(issuer.requests.map(req => req.url.pathname), ['/approved', '/approved']);
  assert.equal(api.requests.at(-1).body, '');
});

test('reports invalid auth configuration and OAuth failure without returning credentials', async t => {
  await assert.rejects(connect(t, { API_AUTH_TYPE: 'basic' }), /requires API_USERNAME and API_PASSWORD/);
  await assert.rejects(connect(t, { API_AUTH_SCHEMES: '{"Service":{"key":"MISSING_TEST_KEY"}}' }), /MISSING_TEST_KEY is required/);
  await assert.rejects(connect(t, {
    API_AUTH_TYPE: 'oauth2-client-credentials',
    OAUTH_TOKEN_URL: 'http://example.test/token', OAUTH_CLIENT_ID: 'id', OAUTH_CLIENT_SECRET: 'secret',
  }), /requires HTTPS/);

  const issuer = await fixture(t, { '/token': (_, res) => json(res, { error_detail: 'opaque-provider-secret' }, 403) });
  const api = await fixture(t, {});
  const { client } = await connect(t, {
    API_BASE_URL: api.origin, API_AUTH_TYPE: 'oauth2-client-credentials',
    OAUTH_TOKEN_URL: `${issuer.origin}/token`, OAUTH_CLIENT_ID: 'client', OAUTH_CLIENT_SECRET: 'local-secret',
  });
  assert.equal((await get(client, '/items')).error, 'OAuth token endpoint returned HTTP 403');
  assert.equal(api.requests.length, 0);
});
