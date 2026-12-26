import type { MiddlewareHandler } from 'hono';
import type { ShellLogger } from './logger.js';

export type AuthMode = 'tailscale' | 'local-dev';

const LOOPBACK_BIND_HOSTS = new Set(['127.0.0.1', '::1']);
const LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '[::1]']);
const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const ALLOWED_FETCH_SITES = new Set(['same-origin', 'none']);

export function assertLoopbackHost(host: string): void {
  const normalized = host.trim();
  if (!LOOPBACK_BIND_HOSTS.has(normalized)) {
    throw new Error(
      `Refusing to bind Assistant Shell to non-loopback HOST "${normalized}"; only 127.0.0.1 or ::1 is permitted (ADR-0005).`,
    );
  }
}

export interface ShellAuthOptions {
  readonly authMode: AuthMode;
  readonly allowedTailscaleUser?: string;
  readonly dashboardBaseUrl?: string;
  readonly host?: string;
  readonly logger?: ShellLogger;
}

interface ParsedHost {
  readonly hostname: string;
  readonly port: string;
  readonly normalizedHost: string;
}

interface AllowedDashboardHost {
  readonly hostname: string;
  readonly explicitPort: string;
  readonly effectivePort: string;
  readonly origin: string;
}

type HostValidationResult =
  | { readonly allowed: false }
  | { readonly allowed: true; readonly kind: 'loopback' | 'dashboard'; readonly normalizedHost: string };

function parseHostHeader(rawHost: string): ParsedHost | null {
  if (!rawHost || /[\s/\\@?#,]/u.test(rawHost)) {
    return null;
  }

  let hostname: string;
  let port = '';

  if (rawHost.startsWith('[')) {
    const match = /^(\[[0-9a-f:.]+\])(?::(\d{1,5}))?$/i.exec(rawHost);
    if (!match || !match[1]) return null;
    hostname = match[1].toLowerCase();
    port = match[2] ?? '';
  } else {
    const colonIndex = rawHost.indexOf(':');
    if (colonIndex !== -1) {
      if (rawHost.indexOf(':', colonIndex + 1) !== -1) return null;
      hostname = rawHost.slice(0, colonIndex).toLowerCase();
      port = rawHost.slice(colonIndex + 1);
      if (!/^\d{1,5}$/.test(port)) return null;
    } else {
      hostname = rawHost.toLowerCase();
    }
  }

  if (!hostname) return null;

  if (port) {
    const portNum = Number(port);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      return null;
    }
  }

  try {
    const parsed = new URL(`http://${hostname}${port ? `:${port}` : ''}`);
    if (
      parsed.username !== '' ||
      parsed.password !== '' ||
      parsed.pathname !== '/' ||
      parsed.search !== '' ||
      parsed.hash !== ''
    ) {
      return null;
    }
    const normalizedHostname = parsed.hostname.toLowerCase();
    return {
      hostname: normalizedHostname,
      port,
      normalizedHost: port ? `${normalizedHostname}:${port}` : normalizedHostname,
    };
  } catch {
    return null;
  }
}

function parseDashboardHost(dashboardBaseUrl?: string): AllowedDashboardHost | null {
  if (!dashboardBaseUrl) return null;
  const parsed = new URL(dashboardBaseUrl);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('DASHBOARD_BASE_URL must use http or https');
  }
  const defaultPort = parsed.protocol === 'https:' ? '443' : '80';
  return {
    hostname: parsed.hostname.toLowerCase(),
    explicitPort: parsed.port,
    effectivePort: parsed.port || defaultPort,
    origin: parsed.origin,
  };
}

function validateHost(
  rawHost: string,
  dashboardHost: AllowedDashboardHost | null,
): HostValidationResult {
  const parsed = parseHostHeader(rawHost);
  if (!parsed) {
    return { allowed: false };
  }

  if (LOOPBACK_HOSTNAMES.has(parsed.hostname)) {
    return { allowed: true, kind: 'loopback', normalizedHost: parsed.normalizedHost };
  }

  if (dashboardHost && parsed.hostname === dashboardHost.hostname) {
    if (parsed.port === '') {
      if (dashboardHost.explicitPort === '') {
        return { allowed: true, kind: 'dashboard', normalizedHost: parsed.normalizedHost };
      }
      return { allowed: false };
    }
    if (parsed.port === dashboardHost.effectivePort) {
      return { allowed: true, kind: 'dashboard', normalizedHost: parsed.normalizedHost };
    }
  }

  return { allowed: false };
}

function isAllowedOrigin(
  rawOrigin: string,
  hostResult: Extract<HostValidationResult, { allowed: true }>,
  dashboardHost: AllowedDashboardHost | null,
): boolean {
  if (!rawOrigin || rawOrigin === 'null') {
    return false;
  }

  let parsed: URL;
  try {
    parsed = new URL(rawOrigin);
  } catch {
    return false;
  }

  if (
    (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
    parsed.origin !== rawOrigin
  ) {
    return false;
  }

  if (hostResult.kind === 'dashboard') {
    return dashboardHost !== null && parsed.origin === dashboardHost.origin;
  }

  // Loopback Host: permit exact loopback origin (or configured DASHBOARD_BASE_URL origin when
  // Tailscale Serve proxies to 127.0.0.1 with a rewritten Host header).
  if (dashboardHost && parsed.origin === dashboardHost.origin) {
    return true;
  }
  return (
    parsed.origin === `http://${hostResult.normalizedHost}` ||
    parsed.origin === `https://${hostResult.normalizedHost}`
  );
}

function isJsonContentType(contentType: string | undefined): boolean {
  if (!contentType) return false;
  const mediaType = contentType.split(';')[0]?.trim().toLowerCase();
  return mediaType === 'application/json';
}

export function createShellAuthMiddleware(options: ShellAuthOptions): MiddlewareHandler {
  if (options.host !== undefined) {
    assertLoopbackHost(options.host);
  }

  const normalizedAllowedUser = options.allowedTailscaleUser?.trim().toLowerCase();
  const dashboardHost = parseDashboardHost(options.dashboardBaseUrl);

  if (options.authMode === 'tailscale' && !normalizedAllowedUser) {
    throw new Error(
      'ALLOWED_TAILSCALE_USER is required when AUTH_MODE=tailscale (fail-closed, ADR-0005).',
    );
  }

  if (options.authMode === 'local-dev') {
    options.logger?.warn(
      { authMode: 'local-dev', host: options.host ?? '127.0.0.1' },
      'AUTH_MODE=local-dev enabled: Tailscale-User-Login authentication is bypassed on loopback',
    );
  }

  return async (c, next) => {
    // 1. Anti-DNS-rebinding Host allowlist validation (applies to every route, including /api/health)
    const hasExplicitHost = c.req.raw.headers.has('host');
    const rawHost = hasExplicitHost
      ? (c.req.header('host') ?? '')
      : (() => {
          try {
            return new URL(c.req.url).host;
          } catch {
            return '';
          }
        })();

    const hostResult = validateHost(rawHost, dashboardHost);
    if (!hostResult.allowed) {
      options.logger?.warn({ host: rawHost, path: c.req.path }, 'Rejected request with disallowed Host header');
      return c.json({ error: 'invalid_host' }, 403);
    }

    // 2. Tailscale identity allowlist (exempt only GET /api/health loopback liveness)
    const isHealthCheck = c.req.method === 'GET' && c.req.path === '/api/health';
    if (!isHealthCheck && options.authMode === 'tailscale') {
      const loginHeader = c.req.header('tailscale-user-login')?.trim().toLowerCase();
      if (!loginHeader || !normalizedAllowedUser || loginHeader !== normalizedAllowedUser) {
        options.logger?.warn({ path: c.req.path }, 'Rejected request with missing or mismatched Tailscale-User-Login');
        return c.json({ error: 'forbidden' }, 403);
      }
    }

    // 3. Same-origin CSRF & Content-Type enforcement on mutating /api/* requests
    const isMutatingApi =
      MUTATING_METHODS.has(c.req.method.toUpperCase()) &&
      (c.req.path === '/api' || c.req.path.startsWith('/api/'));

    if (isMutatingApi) {
      const secFetchSite = c.req.header('sec-fetch-site')?.trim().toLowerCase();
      if (secFetchSite !== undefined && !ALLOWED_FETCH_SITES.has(secFetchSite)) {
        options.logger?.warn(
          { path: c.req.path, method: c.req.method, secFetchSite },
          'Rejected cross-site mutating API request',
        );
        return c.json({ error: 'cross_site_forbidden' }, 403);
      }

      if (c.req.raw.headers.has('origin')) {
        const origin = c.req.header('origin') ?? '';
        if (!isAllowedOrigin(origin, hostResult, dashboardHost)) {
          options.logger?.warn(
            { path: c.req.path, method: c.req.method, origin },
            'Rejected mutating API request with disallowed Origin',
          );
          return c.json({ error: 'invalid_origin' }, 403);
        }
      }

      if (!isJsonContentType(c.req.header('content-type'))) {
        return c.json({ error: 'unsupported_media_type' }, 415);
      }
    }

    return next();
  };
}
