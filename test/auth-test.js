#!/usr/bin/env node

import assert from 'node:assert/strict';
import {
  determineAuthHeaders,
  getDeclaredCredentialHeaderNames,
  hasHeader,
} from '../src/auth.js';

const apiKeyDocument = {
  openapi: '3.0.0',
  security: [{ ApiKeyAuth: [] }],
  components: {
    securitySchemes: {
      ApiKeyAuth: {
        type: 'apiKey',
        in: 'header',
        name: 'x-api-key',
      },
    },
  },
};

assert.deepEqual(
  determineAuthHeaders(apiKeyDocument, '/tweets', 'GET', { apiKey: 'secret' }),
  { 'x-api-key': 'secret' },
);

assert.deepEqual(
  determineAuthHeaders(
    {
      swagger: '2.0',
      security: [{ legacyKey: [] }],
      securityDefinitions: {
        legacyKey: { type: 'apiKey', in: 'header', name: 'X-Legacy-Key' },
      },
    },
    '/items',
    'get',
    { apiKey: 'legacy-secret' },
  ),
  { 'X-Legacy-Key': 'legacy-secret' },
);

assert.deepEqual(
  determineAuthHeaders(
    {
      ...apiKeyDocument,
      paths: { '/public': { get: { security: [] } } },
    },
    '/public',
    'get',
    { apiKey: 'secret' },
  ),
  {},
);

assert.deepEqual(
  determineAuthHeaders(null, '/items', 'get', { apiKey: 'fallback-secret' }),
  { Authorization: 'Bearer fallback-secret' },
);

assert.deepEqual(
  determineAuthHeaders(null, '/items', 'get', {
    apiKey: 'configured-secret',
    bearerToken: 'refreshed-secret',
  }),
  { Authorization: 'Bearer refreshed-secret' },
);

assert.equal(hasHeader({ authorization: 'custom' }, 'Authorization'), true);
assert.equal(hasHeader({ 'X-API-Key': 'custom' }, 'x-api-key'), true);

assert.deepEqual(getDeclaredCredentialHeaderNames(apiKeyDocument), ['x-api-key']);
assert.deepEqual(
  getDeclaredCredentialHeaderNames({
    swagger: '2.0',
    securityDefinitions: {
      queryKey: { type: 'apiKey', in: 'query', name: 'api_key' },
      headerKey: { type: 'apiKey', in: 'header', name: 'X-Secret' },
    },
  }),
  ['X-Secret'],
);

console.log('Authentication header tests passed');
