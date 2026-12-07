#!/usr/bin/env node

import { readFileSync } from 'node:fs';
import Ajv from 'ajv';
import { Server, ProtocolErrorCode, ProtocolError } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { ApiSession } from './api.js';
import { readConfig } from './config.js';

const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const nonEmptyString = { type: 'string', pattern: '\\S' };
const pathSchema = { ...nonEmptyString, maxLength: 8192 };
const methodSchema = { type: 'string', pattern: '^[A-Za-z]+$' };
const executableMethods = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'];
const executableMethod = {
  type: 'string',
  pattern: `^(?:${executableMethods.map(method => method.replace(/[A-Z]/g, c => `[${c}${c.toLowerCase()}]`)).join('|')})$`,
};
const scalar = { type: ['string', 'number', 'boolean', 'null'] };
const readOnly = { readOnlyHint: true, openWorldHint: false };
const definitions = [
  {
    name: 'fetch_swagger_info',
    description: 'Load Swagger or OpenAPI documentation in JSON or YAML.',
    properties: { url: pathSchema },
    annotations: { readOnlyHint: true, openWorldHint: true },
    call: (api, { url }) => api.fetchDocument(url),
  },
  {
    name: 'list_endpoints',
    description: 'List the documented API operations with their methods, paths and summaries.',
    annotations: readOnly,
    call: api => api.listEndpoints(),
  },
  {
    name: 'get_endpoint_details',
    description: 'Inspect parameters, request bodies and responses for a documented operation.',
    properties: { path: pathSchema, method: methodSchema },
    required: ['path', 'method'],
    annotations: readOnly,
    call: (api, args) => api.endpointDetails(args),
  },
  {
    name: 'execute_api_request',
    description: 'Send an HTTP request to the configured API. A request can change remote data.',
    properties: {
      method: executableMethod,
      path: pathSchema,
      params: {
        type: 'object',
        description: 'Query parameters. Arrays are sent as repeated keys.',
        additionalProperties: { anyOf: [scalar, { type: 'array', items: scalar }] },
      },
      body: { description: 'JSON value to send as the request body.' },
      headers: { type: 'object', additionalProperties: { type: 'string' } },
    },
    required: ['method', 'path'],
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    call: (api, args) => api.execute(args),
  },
  {
    name: 'validate_api_response',
    description: 'Check a JSON value against a documented status and response schema.',
    properties: {
      path: pathSchema,
      method: methodSchema,
      statusCode: { type: 'integer', minimum: 100, maximum: 599 },
      responseBody: { description: 'Decoded response value, including strings and null.' },
      contentType: { ...nonEmptyString, description: 'Response media type, such as application/json.' },
    },
    required: ['path', 'method', 'statusCode', 'responseBody'],
    annotations: readOnly,
    call: (api, args) => api.validateResponse(args),
  },
];

const validator = new Ajv({ allErrors: true, allowUnionTypes: true, ownProperties: true });
const tools = new Map(definitions.map(({ name, description, properties = {}, required = [], annotations, call }) => {
  const inputSchema = { type: 'object', properties, required, additionalProperties: false };
  return [name, { definition: { name, description, inputSchema, annotations }, call, validate: validator.compile(inputSchema) }];
}));

function createServer(config) {
  const api = new ApiSession(config);
  const server = new Server({ name: 'swagger-mcp', version }, { capabilities: { tools: {} } });
  server.setRequestHandler('tools/list', async () => ({
    tools: Array.from(tools.values(), tool => tool.definition),
  }));
  server.setRequestHandler('tools/call', async ({ params }) => {
    const tool = tools.get(params.name);
    if (!tool) throw new ProtocolError(ProtocolErrorCode.InvalidParams, `Unknown tool: ${params.name}`);
    const args = params.arguments ?? {};
    if (!tool.validate(args)) {
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, validator.errorsText(tool.validate.errors));
    }

    try {
      const result = await tool.call(api, args);
      return { content: [{ type: 'text', text: JSON.stringify(result) }], isError: false };
    } catch (error) {
      return { content: [{ type: 'text', text: error.message }], isError: true };
    }
  });
  return server;
}

try {
  const config = readConfig();
  serveStdio(() => createServer(config));
} catch (error) {
  console.error(`swagger-mcp: ${error.message}`);
  process.exitCode = 1;
}
