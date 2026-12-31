/**
 * Chia MCP server on Cloudflare Workers.
 *
 * - `/mcp`: stateless MCP (streamable HTTP), protected by OAuth 2.1, or by a group-locked service key.
 * - `/authorize`: consent + Chia sign-in; the Chia JWT is stored (encrypted) in the grant props.
 * - Tools call the Chia API Worker through the `CHIA_API` service binding.
 */
import * as Sentry from "@sentry/cloudflare";
import { ExternalTokenError, OAuthError, OAuthProvider, type TokenExchangeCallbackOptions } from "@cloudflare/workers-oauth-provider";
import { createMcpHandler } from "agents/mcp/server";
import { handleAuthorize, homePage } from "./authorize";
import { ChiaApiError, chiaFetch, refreshTokens } from "./chia";
import { sentryOptions } from "./sentry";
import { createServer, reportApiError, type Props } from "./tools";

const mcpHandler = createMcpHandler(createServer);

const RESOURCE = "https://mcp.chia.dongtran.asia/mcp";
const SERVICE_KEY_PREFIX = "chia_sk_";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const GROUP_NAME_MAX = 80;
const KEY_CHECK_TTL_MS = 5 * 60 * 1000;
const KEY_CHECK_MAX = 100;

const REFRESH_WINDOW_S = 30 * 24 * 3600;

function jwtExp(token: string): number | null {
  try {
    const payload = JSON.parse(atob(token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/")));
    return typeof payload.exp === "number" ? payload.exp : null;
  } catch {
    return null;
  }
}

/** On MCP token refresh, rotate the stored Chia tokens when they get close to expiry. */
async function tokenExchangeCallback(opts: TokenExchangeCallbackOptions<Env>) {
  if (opts.grantType !== "refresh_token") return;
  const props = opts.props as Props;
  const exp = jwtExp(props.chiaToken);
  if (!props.chiaRefreshToken || (exp !== null && exp - Date.now() / 1000 > REFRESH_WINDOW_S)) return;
  try {
    const t = await refreshTokens(opts.env, props.chiaRefreshToken);
    const next: Props = { ...props, chiaToken: t.access_token, chiaRefreshToken: t.refresh_token ?? props.chiaRefreshToken };
    return { accessTokenProps: next, newProps: next };
  } catch (e) {
    if (e instanceof ChiaApiError && e.status === 401) {
      throw new OAuthError("invalid_grant", { description: "Chia session expired; sign in again." });
    }
    Sentry.captureException(e, { level: "warning", tags: { area: "token_refresh" } });
    return; // transient failure: keep the current Chia token
  }
}

/** Group names are free text set by group admins and go into the server instructions: keep them one inert line. */
function safeGroupName(name: unknown): string {
  const line = String(name ?? "").replace(/[\p{Cc}"`]/gu, " ").replace(/\s+/g, " ").trim();
  return Array.from(line).slice(0, GROUP_NAME_MAX).join("").trim() || "this group";
}

/** The key could not be checked: refuse it without passing the API's detail text on. */
function keyCheckFailed(e: unknown): ExternalTokenError {
  const status = e instanceof ChiaApiError ? e.status : null;
  if (status === null) Sentry.captureException(new Error(`Service key check failed: ${e instanceof Error ? e.name : typeof e}`));
  else if (status >= 500) reportApiError(e as ChiaApiError, "GET", "/api/v1/groups");
  return new ExternalTokenError("temporarily_unavailable", {
    description: "The service key could not be checked. Try again later.",
    statusCode: status === 429 ? 429 : 503,
  });
}

/**
 * Successful key checks by SHA-256 of the key, oldest first: the check makes the API compute the group's balances.
 * An entry skips only that check. Every tool call still sends the key to the API, so a revoked key gets 401 there.
 */
const checkedKeys = new Map<string, { groupId: string; groupName: string; expiresAt: number }>();

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

function rememberKey(hash: string, groupId: string, groupName: string) {
  const now = Date.now();
  checkedKeys.delete(hash); // re-insert at the end, so the order stays oldest first
  for (const [k, v] of checkedKeys) {
    if (v.expiresAt > now && checkedKeys.size < KEY_CHECK_MAX) break;
    checkedKeys.delete(k);
  }
  checkedKeys.set(hash, { groupId, groupName, expiresAt: now + KEY_CHECK_TTL_MS });
}

function serviceProps(token: string, groupId: string, groupName: string) {
  const props: Props = { userId: "service", chiaToken: token, service: { groupId, groupName } };
  return { props, audience: RESOURCE };
}

/** Accept a Chia service key as the bearer: the API must list the one group it is locked to. */
async function resolveServiceKey({ token, env }: { token: string; env: Env }) {
  if (!token.startsWith(SERVICE_KEY_PREFIX)) return null;
  const hash = await sha256Hex(token);
  const known = checkedKeys.get(hash);
  if (known && known.expiresAt > Date.now()) return serviceProps(token, known.groupId, known.groupName);
  let groups: unknown;
  try {
    groups = await chiaFetch(env, "GET", "/api/v1/groups", { token });
  } catch (e) {
    if (e instanceof ChiaApiError && (e.status === 401 || e.status === 403)) return null;
    throw keyCheckFailed(e);
  }
  const group = (Array.isArray(groups) ? groups[0] : undefined) as { id?: unknown; name?: unknown } | undefined;
  if (typeof group?.id !== "string" || !UUID.test(group.id)) return null;
  const groupName = safeGroupName(group.name);
  rememberKey(hash, group.id, groupName);
  return serviceProps(token, group.id, groupName);
}

const provider = new OAuthProvider<Env>({
  apiRoute: "/mcp",
  apiHandler: {
    fetch(request: Request, env: Env, ctx: ExecutionContext) {
      return mcpHandler(request, env, ctx);
    },
  },
  defaultHandler: {
    async fetch(request: Request, env: Env) {
      const { pathname } = new URL(request.url);
      if (pathname === "/authorize") return handleAuthorize(request, env as never);
      if (pathname === "/" && request.method === "GET") return homePage();
      if (pathname === "/health") return Response.json({ status: "ok" });
      return new Response("Not found", { status: 404 });
    },
  },
  authorizeEndpoint: "/authorize",
  tokenEndpoint: "/oauth/token",
  clientRegistrationEndpoint: "/oauth/register",
  scopesSupported: ["chia"],
  resourceMetadata: {
    resource: RESOURCE,
    authorization_servers: ["https://mcp.chia.dongtran.asia"],
    resource_name: "Chia Expense Splitter",
  },
  accessTokenTTL: 3600,
  refreshTokenTTL: 365 * 24 * 3600,
  tokenExchangeCallback,
  resolveExternalToken: resolveServiceKey,
});

export default Sentry.withSentry(sentryOptions, provider);
