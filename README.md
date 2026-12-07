<div align="center">

# Swagger MCP

**Explore OpenAPI contracts, call endpoints, and verify responses.**

[![npm version][npm-badge]][npm-package]
[![CI][ci-badge]][ci-workflow]
[![Node.js 20+][node-badge]][node-download]
[![MIT license][license-badge]](LICENSE)

[Quick start](#quick-start) · [Authentication](#authentication) · [Tools](#tools) · [Development](#development) · [Releasing](#releasing)

</div>

Swagger MCP connects an MCP client to a REST API over stdio. It discovers Swagger 2.0 and OpenAPI 3.0/3.1 contracts in JSON or YAML, lets you inspect operations and schemas, and sends requests to a configured API. It supports both legacy MCP clients and the `2026-07-28` protocol revision.

## Quick start

**Requires Node.js 20 or later.**

Use this configuration in a client that accepts `mcpServers`, such as Cursor.

```json
{
  "mcpServers": {
    "swagger-mcp": {
      "command": "npx",
      "args": ["-y", "swagger-mcp"],
      "env": {
        "API_BASE_URL": "https://api.example.com/v1",
        "API_DOCS_URL": "https://api.example.com/openapi.yaml",
        "API_AUTH_TYPE": "none"
      }
    }
  }
}
```

<details>
<summary><strong>VS Code</strong></summary>

Save this in `.vscode/mcp.json`.

```json
{
  "servers": {
    "swagger-mcp": {
      "command": "npx",
      "args": ["-y", "swagger-mcp"],
      "env": {
        "API_BASE_URL": "https://api.example.com/v1",
        "API_DOCS_URL": "https://api.example.com/openapi.yaml"
      }
    }
  }
}
```

</details>

<details>
<summary><strong>Use a local build</strong></summary>

Run `npm ci` and `npm run build` in the checkout. In your MCP server entry, set `command` to `node` and set `args` to the absolute path to the checkout’s `dist/server.js`.

</details>

Try asking your MCP client to *load the API documentation, show the order endpoints, and explain the response schema for `GET /orders/{id}`*.

| Setting | Purpose |
| --- | --- |
| `API_BASE_URL` | Destination for API requests. Include a prefix such as `/v1` when needed. |
| `API_DOCS_URL` | Optional absolute documentation URL or a path relative to the API base. If omitted or unavailable, common documentation paths are tried. |
| `API_TIMEOUT_MS` | Time budget for a request or documentation search. Defaults to 10,000 ms. |

The server reads process environment variables and a local `.env` file, with process values taking precedence. If neither source provides settings, it looks for `swagger-mcp` in `.vscode/mcp.json`, `.cursor/mcp.json`, `.windsurf/mcp.json`, `mcp.json`, then `.mcp/config.json`. To explore documentation without making API requests, supply an absolute `API_DOCS_URL` or pass one to `fetch_swagger_info`.

## Authentication

Set `API_AUTH_TYPE` to select a mode. It defaults to `auto`.

| Mode | Credentials and behavior |
| --- | --- |
| `auto` | Follows the security requirements in the loaded document. For operations without a declaration, it can use a session token, `API_BEARER_TOKEN`, legacy Bearer `API_KEY`, Basic credentials, or configured OAuth client credentials. |
| `none` | Sends requests without automatic credentials. Headers explicitly passed by the caller still work. |
| `bearer` | Sends `API_BEARER_TOKEN` in the Authorization header. Use it for service tokens and pre-issued OAuth or OpenID Connect access tokens. |
| `basic` | Uses `API_USERNAME` and `API_PASSWORD`. |
| `api-key` | Uses `API_KEY` with `API_KEY_IN` set to `header`, `query`, or `cookie`. `API_KEY_NAME` defaults to `X-API-Key` for headers and `api_key` for queries and cookies. |
| `oauth2-client-credentials` | Exchanges client credentials for a Bearer access token at an explicitly configured token URL, then caches the token until it needs renewal. |

### Combine OpenAPI security schemes

With `auto`, load the API document before calling an endpoint that uses declared security. Schemes within one security requirement are applied together. The server walks alternative requirements in document order until it finds one with usable credentials. An empty requirement permits anonymous requests.

Use `API_AUTH_SCHEMES` to map scheme names to environment variables. For example, an operation declaring both `TenantKey` and `MemberBearer` can use an API key and a separate Bearer token.

```dotenv
API_AUTH_TYPE=auto
API_AUTH_SCHEMES='{"TenantKey":{"key":"TENANT_API_KEY"},"MemberBearer":{"token":"MEMBER_TOKEN"}}'
```

Set `TENANT_API_KEY` and `MEMBER_TOKEN` in the process environment or `.env`. A named Basic scheme uses the `username` and `password` fields to reference its two environment variables. A caller-supplied Authorization header takes precedence for that header while other declared credentials can still be applied.

<details>
<summary><strong>OAuth 2.0 client credentials</strong></summary>

```dotenv
API_AUTH_TYPE=oauth2-client-credentials
OAUTH_TOKEN_URL=https://identity.example.com/oauth/token
OAUTH_CLIENT_ID=swagger-client
OAUTH_CLIENT_SECRET=replace-with-your-secret
OAUTH_SCOPE=orders:read
OAUTH_CLIENT_AUTH=client_secret_basic
```

`OAUTH_SCOPE` is optional. Set `OAUTH_CLIENT_AUTH=client_secret_post` if your issuer expects credentials in the form body. `OAUTH_TOKEN_URL` requires HTTPS except for local loopback services. A documented OAuth2 scheme can use the configured exchange in `auto` mode. The server takes the token URL from your configuration.

</details>

> [!NOTE]
> API requests stay within `API_BASE_URL`. Automatic credentials for documentation are scoped to the API origin, or the configured docs origin for a docs-only session. API redirects are returned to the caller. An eligible read can retry once after a `401`, while write requests return the original status. Automatically added query keys are redacted from reported URLs.

## Tools

| Tool | Use it to |
| --- | --- |
| `fetch_swagger_info` | Load a contract and see its title, version, URL, and counts. Pass `url` to select a document for this session. |
| `list_endpoints` | List methods, paths, summaries, operation IDs, and tags. |
| `get_endpoint_details` | Inspect an operation by `path` and `method`, including parameters, request bodies, response schemas, and examples. |
| `execute_api_request` | Send a request using `method`, `path`, and optional `params`, `headers`, and JSON `body`. Array query values are repeated keys. HTTP error statuses and bodies are available for inspection. |
| `validate_api_response` | Check a decoded `responseBody` using `path`, `method`, `statusCode`, and optional `contentType`. |

For a base of `https://api.example.com/v1`, use `/orders/42` or `https://api.example.com/v1/orders/42`. HTTP response bodies are limited to 5 MiB. Validation selects an exact status, a matching status range, then the default response. Pass `contentType` when the documented response has several formats. Schema references resolve within the loaded document.

## Development

```sh
git clone https://github.com/amrsa1/swagger-mcp.git
cd swagger-mcp
npm ci
npm test
npm run test:coverage
npm run test:package
```

CI runs the stdio integration suite on Node.js 20, 22, and 24. Tests use local HTTP fixtures, including an OAuth issuer. The package check installs the npm tarball into a temporary directory and runs the same suite against the installed executable.

## Releasing

The publish workflow uses npm Trusted Publishing through GitHub Actions OIDC. It builds and tests the tarball before granting the separate publish job OIDC access. That job verifies the tarball checksum and publishes the tested artifact. npm generates provenance for public GitHub repositories. [npm Trusted Publishing](https://docs.npmjs.com/trusted-publishers/)

Register a GitHub Actions trusted publisher in the npm settings for `swagger-mcp` using these values.

| npm setting | Value |
| --- | --- |
| Organization or user | `amrsa1` |
| Repository | `swagger-mcp` |
| Workflow filename | `publish.yml` |
| Environment | `npm` |
| Allowed operation | `npm publish` |

After registration, push a new `v<version>` tag that matches the version in `package.json`. The workflow also accepts a manual run from that tag. [Package on npm][npm-package] · [Publish workflow](.github/workflows/publish.yml)

[npm-badge]: https://img.shields.io/npm/v/swagger-mcp?color=cb3837
[npm-package]: https://www.npmjs.com/package/swagger-mcp
[ci-badge]: https://github.com/amrsa1/swagger-mcp/actions/workflows/ci.yml/badge.svg?branch=main
[ci-workflow]: https://github.com/amrsa1/swagger-mcp/actions/workflows/ci.yml
[node-badge]: https://img.shields.io/badge/Node.js-20%2B-3C873A
[node-download]: https://nodejs.org/
[license-badge]: https://img.shields.io/badge/license-MIT-334155
