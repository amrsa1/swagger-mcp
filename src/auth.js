function basicHeader(username, password) {
  return {
    Authorization: `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`,
  };
}

function fallbackHeaders(credentials) {
  const token = credentials.bearerToken || credentials.apiKey;
  if (token) {
    return { Authorization: `Bearer ${token}` };
  }
  if (credentials.username && credentials.password) {
    return basicHeader(credentials.username, credentials.password);
  }
  return {};
}

function resolveScheme(scheme, credentials) {
  if (scheme.type === 'apiKey' && scheme.in === 'header' && credentials.apiKey) {
    return { [scheme.name]: credentials.apiKey };
  }

  const schemeName = scheme.scheme?.toLowerCase();
  if ((scheme.type === 'http' && schemeName === 'bearer') || scheme.type === 'oauth2') {
    const token = credentials.bearerToken || credentials.apiKey;
    return token ? { Authorization: `Bearer ${token}` } : null;
  }

  if (
    (scheme.type === 'http' && schemeName === 'basic') ||
    scheme.type === 'basic'
  ) {
    return credentials.username && credentials.password
      ? basicHeader(credentials.username, credentials.password)
      : null;
  }

  return null;
}

export function hasHeader(headers, name) {
  const normalizedName = name.toLowerCase();
  return Object.keys(headers).some((header) => header.toLowerCase() === normalizedName);
}

export function getDeclaredCredentialHeaderNames(document) {
  if (!document) {
    return [];
  }

  const schemes = {
    ...(document.securityDefinitions || {}),
    ...(document.components?.securitySchemes || {}),
  };

  return Object.values(schemes)
    .filter(
      (scheme) =>
        scheme?.type === 'apiKey' &&
        scheme.in === 'header' &&
        typeof scheme.name === 'string',
    )
    .map((scheme) => scheme.name);
}

export function determineAuthHeaders(document, path, method, credentials) {
  if (!document) {
    return fallbackHeaders(credentials);
  }

  const operation = document.paths?.[path]?.[method.toLowerCase()];
  const requirements = Object.hasOwn(operation || {}, 'security')
    ? operation.security
    : document.security;

  if (!Array.isArray(requirements)) {
    return fallbackHeaders(credentials);
  }
  if (requirements.length === 0) {
    return {};
  }

  const schemes = {
    ...(document.securityDefinitions || {}),
    ...(document.components?.securitySchemes || {}),
  };

  for (const requirement of requirements) {
    const names = Object.keys(requirement);
    if (names.length === 0) {
      return {};
    }

    const headers = {};
    let satisfied = true;
    for (const name of names) {
      const resolved = schemes[name] && resolveScheme(schemes[name], credentials);
      if (!resolved) {
        satisfied = false;
        break;
      }
      Object.assign(headers, resolved);
    }
    if (satisfied) {
      return headers;
    }
  }

  return fallbackHeaders(credentials);
}
