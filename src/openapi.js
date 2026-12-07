import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { parse as parseYaml } from 'yaml';
import { isJsonMediaType } from './http.js';

export const operationMethods = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'];
const schemaMaps = ['properties', 'patternProperties', 'dependentSchemas', '$defs', 'definitions'];
const schemaArrays = ['allOf', 'anyOf', 'oneOf', 'prefixItems'];
const schemaChildren = [
  'items', 'additionalProperties', 'unevaluatedProperties', 'unevaluatedItems',
  'propertyNames', 'contains', 'not', 'if', 'then', 'else', 'contentSchema',
];
const validatorOptions = { strict: false, ownProperties: true, allErrors: true, addUsedSchema: false };
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const own = (value, key) => value != null && Object.hasOwn(value, key) ? value[key] : undefined;

export function parseDocument(text) {
  let parsed;
  try {
    try {
      parsed = JSON.parse(text);
    } catch {
      const yaml = parseYaml(text, { schema: 'core', maxAliasCount: 50, logLevel: 'silent' });
      parsed = yaml === undefined ? undefined : JSON.parse(JSON.stringify(yaml));
    }
  } catch {
    throw new Error('Documentation is not valid JSON or YAML');
  }
  if (!isObject(parsed) || !(parsed.swagger === '2.0' || /^3\.[01]\.\d+$/.test(parsed.openapi ?? ''))) {
    throw new Error('Expected a Swagger 2.0 or OpenAPI 3.0/3.1 document');
  }
  const paths = Object.hasOwn(parsed, 'paths') ? parsed.paths : {};
  if (!isObject(paths) || (!Object.hasOwn(parsed, 'paths') && !/^3\.1\./.test(parsed.openapi ?? '')) ||
    Object.entries(paths).some(([path, item]) => path.startsWith('/') && !isObject(item))) {
    throw new Error('Documentation must contain a valid paths object');
  }
  return parsed;
}

function readPointer(root, ref) {
  const pointer = decodeURIComponent(ref.slice(1));
  if (!pointer.startsWith('/')) return undefined;
  return pointer.slice(1).split('/').reduce(
    (node, part) => own(node, part.replaceAll('~1', '/').replaceAll('~0', '~')), root,
  );
}

function dereference(document, value) {
  const visited = new Set();
  while (isObject(value) && typeof value.$ref === 'string') {
    const ref = value.$ref;
    if (!ref.startsWith('#/')) throw new Error('Only local OpenAPI references are supported');
    if (visited.has(ref)) throw new Error(`Circular OpenAPI reference: ${ref}`);
    visited.add(ref);
    value = readPointer(document, ref);
    if (!isObject(value)) throw new Error(`Unresolved OpenAPI reference: ${ref}`);
  }
  return value;
}

function compileSchema(document, schema, ajv) {
  const legacy = !/^3\.1\./.test(document.openapi ?? '');
  const references = new Map();
  const targets = {};
  const rootSchema = schema;
  let referenceKey = '__swaggerMcpReferences';
  while (Object.hasOwn(rootSchema.$defs ?? {}, referenceKey)) referenceKey += '_';

  function normalize(value, resource = rootSchema) {
    if (!isObject(value)) return value;
    if (!legacy && typeof value.$id === 'string') resource = value;
    const result = { ...value };

    if (value.$async) throw new Error('Asynchronous JSON schemas are unsupported');
    if (typeof value.$ref === 'string' && value.$ref.startsWith('#/')) {
      const local = readPointer(resource, value.$ref);
      const target = resource === rootSchema && local === undefined ? readPointer(document, value.$ref) : undefined;
      if (target !== undefined) {
        if (!references.has(value.$ref)) {
          if (!legacy && typeof target?.$id === 'string') {
            const id = new URL(target.$id, 'https://swagger-mcp.invalid/').href;
            references.set(value.$ref, id);
            ajv.addSchema({ ...normalize(target), $id: id });
          } else {
            const key = `schema${references.size}`;
            references.set(value.$ref, `#/$defs/${referenceKey}/$defs/${key}`);
            targets[key] = normalize(target);
          }
        }
        result.$ref = references.get(value.$ref);
      } else if (local === undefined) {
        throw new Error(`Unresolved schema reference: ${value.$ref}`);
      }
    } else if (typeof value.$ref === 'string' && !value.$ref.startsWith('#')) {
      throw new Error('Only local schema references are supported');
    }

    if (legacy && value.$ref) return { $ref: result.$ref };
    for (const key of schemaMaps) {
      if (isObject(value[key])) {
        result[key] = Object.fromEntries(Object.entries(value[key]).map(([name, child]) => [name, normalize(child, resource)]));
      }
    }
    for (const key of schemaArrays) {
      if (Array.isArray(value[key])) result[key] = value[key].map(child => normalize(child, resource));
    }
    for (const key of schemaChildren) {
      if (Object.hasOwn(value, key)) result[key] = normalize(value[key], resource);
    }

    if (legacy) {
      delete result.nullable;
      if (value.nullable === true && typeof value.type === 'string') result.type = [value.type, 'null'];
      if (value.type === 'file') result.type = 'string';
      for (const [exclusive, inclusive] of [['exclusiveMinimum', 'minimum'], ['exclusiveMaximum', 'maximum']]) {
        if (typeof value[exclusive] !== 'boolean') continue;
        delete result[exclusive];
        if (value[exclusive] && typeof value[inclusive] === 'number') {
          result[exclusive] = value[inclusive];
          delete result[inclusive];
        }
      }
    }

    if (!document.swagger && Array.isArray(value.required)) {
      result.required = value.required.filter(name => {
        const property = own(value.properties, name);
        const target = property?.$ref?.startsWith('#/') && readPointer(document, property.$ref);
        return !(property?.writeOnly || target?.writeOnly);
      });
    }
    return result;
  }

  const root = normalize(schema);
  // Keep the response schema at the root so its own local JSON pointers still work.
  if (!Object.keys(targets).length) return ajv.compile(root);
  return ajv.compile({ ...root, $defs: { ...root.$defs, [referenceKey]: { $defs: targets } } });
}

function mediaSelection(content, requestedType) {
  const types = Object.keys(content ?? {});
  if (!requestedType) {
    const name = types.find(type => type.toLowerCase() === 'application/json') ??
      types.find(type => isJsonMediaType(type)) ?? types[0];
    return own(content, name);
  }
  const type = requestedType.split(';', 1)[0].trim().toLowerCase();
  const [major] = type.split('/');
  for (const pattern of [type, `${major}/*`, '*/*']) {
    const name = types.find(candidate => candidate.toLowerCase() === pattern);
    if (name) return own(content, name);
  }
  return undefined;
}

function locationMatches(template, pathname) {
  const pattern = template.split('/');
  const parts = pathname.split('/');
  if (pattern.length !== parts.length) return false;

  return pattern.every((segment, index) => {
    const literals = segment.split(/\{[^{}\/]+\}/);
    const part = parts[index];
    if (literals.length === 1) return segment === part;
    if (!part.startsWith(literals[0]) || !part.endsWith(literals.at(-1))) return false;

    const end = part.length - literals.at(-1).length;
    let offset = literals[0].length;
    for (const literal of literals.slice(1, -1)) {
      const found = part.indexOf(literal, offset + 1);
      if (found < 0 || found >= end) return false;
      offset = found + literal.length;
    }
    return offset < end;
  });
}

export class OpenApiDocument {
  #document;
  #routes;
  #validators = new WeakMap();

  constructor(document, url, baseUrl) {
    this.#document = document;
    this.url = url;
    this.#routes = Object.keys(document.paths ?? {}).filter(path => path.startsWith('/'));
    const { info, swagger, openapi, servers, tags } = document;
    this.summary = {
      title: info?.title || 'API Documentation',
      version: info?.version || 'Unknown',
      description: info?.description || 'No description available',
      swaggerVersion: swagger || openapi,
      servers: servers ?? (baseUrl ? [{ url: baseUrl.href }] : []),
      pathCount: this.#routes.length,
      tagCount: Array.isArray(tags) ? tags.length : 0,
      docsUrl: url.href,
    };
  }

  pathItem(path) {
    return dereference(this.#document, own(this.#document.paths, path));
  }

  findOperation(path, method) {
    const exact = own(this.pathItem(path), method);
    if (isObject(exact)) return { path, operation: exact };
    // A concrete path declared for another method still takes precedence.
    if (this.#routes.includes(path)) return undefined;
    const matches = this.#routes.filter(route => route.includes('{') && locationMatches(route, path));
    matches.sort((a, b) => b.replace(/\{[^{}]+\}/g, '').length - a.replace(/\{[^{}]+\}/g, '').length);
    const match = matches[0];
    const operation = match && own(this.pathItem(match), method);
    return isObject(operation) ? { path: match, operation } : undefined;
  }

  requireOperation(path, method) {
    const found = this.findOperation(path, method.toLowerCase());
    if (!found) throw new Error(`Endpoint ${method.toUpperCase()} ${path} not found in the documentation`);
    return found;
  }

  list() {
    return this.#routes.flatMap(path => {
      const item = this.pathItem(path);
      return Object.entries(item).flatMap(([method, operation]) => {
        if (!operationMethods.includes(method) || !isObject(operation)) return [];
        const { summary = '', operationId = '', tags = [] } = operation;
        return [{ path, method: method.toUpperCase(), summary, operationId, tags }];
      });
    });
  }

  details(path, method) {
    const { path: route, operation } = this.requireOperation(path, method);
    const parameters = new Map();
    for (const entry of [...(this.pathItem(route).parameters ?? []), ...(operation.parameters ?? [])]) {
      const parameter = dereference(this.#document, entry);
      parameters.set(JSON.stringify([parameter.in, parameter.name]), parameter);
    }

    const responses = Object.fromEntries(Object.entries(operation.responses ?? {}).map(([status, spec]) => {
      const response = dereference(this.#document, spec);
      const media = mediaSelection(response.content);
      return [status, {
        description: response.description ?? '',
        schema: response.schema ?? media?.schema ?? null,
        examples: response.examples ?? media?.examples ?? (Object.hasOwn(media ?? {}, 'example') ? media.example : null),
        ...(response.content && { content: response.content }),
      }];
    }));
    const requestBody = dereference(this.#document, operation.requestBody) ?? null;
    const offered = [...new Set(Object.values(responses).flatMap(response => Object.keys(response.content ?? {})))];
    return {
      summary: operation.summary ?? '',
      description: operation.description ?? '',
      operationId: operation.operationId ?? '',
      parameters: [...parameters.values()],
      requestBody,
      responses,
      consumes: operation.consumes ?? this.#document.consumes ??
        (requestBody?.content ? Object.keys(requestBody.content) : ['application/json']),
      produces: operation.produces ?? this.#document.produces ?? (offered.length ? offered : ['application/json']),
    };
  }

  security(path, method) {
    const operation = this.findOperation(path, method)?.operation;
    const requirements = operation?.security ?? this.#document.security;
    const schemes = this.#document.securityDefinitions ?? this.#document.components?.securitySchemes;
    return requirements?.map(requirement => Object.keys(requirement).map(
      name => ({ name, scheme: dereference(this.#document, own(schemes, name)) }),
    ));
  }

  validate(path, method, statusCode, responseBody, contentType) {
    const { operation } = this.requireOperation(path, method);
    const responses = operation.responses ?? {};
    const expectedStatusCodes = Object.keys(responses);
    const spec = own(responses, statusCode) ?? own(responses, `${Math.floor(statusCode / 100)}XX`) ?? own(responses, 'default');
    if (!spec) {
      return { valid: false, errors: [`No response documented for status ${statusCode}`], expectedStatusCodes, actualStatusCode: statusCode };
    }

    const responseSpec = dereference(this.#document, spec);
    const media = mediaSelection(responseSpec.content, contentType);
    const schema = responseSpec.schema ?? media?.schema ?? null;
    const errors = [];
    if (!media && contentType && responseSpec.content && Object.keys(responseSpec.content).length) {
      errors.push(`No response content documented for ${contentType}`);
    } else if (schema === false) {
      errors.push('/ is rejected by the schema');
    } else if (schema !== null && schema !== true) {
      const validate = this.compile(schema);
      if (!validate(responseBody)) {
        errors.push(...validate.errors.slice(0, 25).map(error => `${error.instancePath || '/'} ${error.message}`));
      }
    }
    return { valid: errors.length === 0, errors, schema, expectedStatusCodes, actualStatusCode: statusCode, responseSpec };
  }

  compile(schema) {
    if (!isObject(schema)) throw new Error('Documentation contains an invalid response schema');
    if (!this.#validators.has(schema)) {
      const ajv = addFormats(new Ajv2020(validatorOptions));
      this.#validators.set(schema, compileSchema(this.#document, schema, ajv));
    }
    return this.#validators.get(schema);
  }
}
