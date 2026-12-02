/**
 * Scopes a service API key (`plk_...`) can carry, and the routes each scope allows.
 *
 * Enforcement is deliberately simple: the auth guard checks the request method and
 * path against the rules of every scope on the key. Role checks (`@Roles('admin')`)
 * still apply on top, so a scope can only narrow what the key's role already permits.
 */
export const API_KEY_SCOPES = ['llm:execute', 'usage:read', 'admin:*'] as const;
export type ApiKeyScope = (typeof API_KEY_SCOPES)[number];

export const DEFAULT_API_KEY_SCOPES: ApiKeyScope[] = ['llm:execute'];

interface RouteRule {
  method: string; // HTTP method, or '*' for any
  path: RegExp; // matched against the path without the /api prefix or query string
}

const SCOPE_RULES: Record<ApiKeyScope, RouteRule[]> = {
  'llm:execute': [
    { method: 'POST', path: /^\/llm\/(route|fanout|batches)$/ },
    { method: 'POST', path: /^\/llm\/batches\/[^/]+\/cancel$/ },
    { method: 'GET', path: /^\/llm\/batches(\/[^/]+)?$/ },
    { method: 'POST', path: /^\/prompts\/(preview|run|run\/stream)$/ },
    { method: 'POST', path: /^\/tokens\/estimate$/ },
    { method: 'GET', path: /^\/providers\/models$/ },
    { method: '*', path: /^\/conversations(\/.*)?$/ },
    { method: 'POST', path: /^\/experiments\/run$/ },
  ],
  'usage:read': [{ method: 'GET', path: /^\/usage\/(status|ledger|attribution)$/ }],
  'admin:*': [{ method: '*', path: /.*/ }],
};

/** Normalizes `/api/llm/batches?x=1` to `/llm/batches`. */
export function normalizeRoutePath(originalUrl: string): string {
  const withoutQuery = originalUrl.split('?')[0];
  const withoutPrefix = withoutQuery.replace(/^\/api(?=\/|$)/, '');
  const trimmed = withoutPrefix.length > 1 ? withoutPrefix.replace(/\/+$/, '') : withoutPrefix;
  return trimmed || '/';
}

export function isKnownScope(scope: string): scope is ApiKeyScope {
  return (API_KEY_SCOPES as readonly string[]).includes(scope);
}

/** True when at least one granted scope allows this method + path. Unknown scopes grant nothing. */
export function isRequestAllowedByScopes(
  scopes: readonly string[],
  method: string,
  originalUrl: string,
): boolean {
  const path = normalizeRoutePath(originalUrl);
  const verb = method.toUpperCase();
  return scopes.filter(isKnownScope).some((scope) =>
    SCOPE_RULES[scope].some((rule) => (rule.method === '*' || rule.method === verb) && rule.path.test(path)),
  );
}
