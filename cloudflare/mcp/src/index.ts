/**
 * Chia MCP server on Cloudflare Workers.
 *
 * - `/mcp`: stateless MCP (streamable HTTP), protected by OAuth 2.1.
 * - `/authorize`: consent + Chia sign-in; the Chia JWT is stored (encrypted) in the grant props.
 * - Tools call the Chia API Worker through the `CHIA_API` service binding.
 */
import * as Sentry from "@sentry/cloudflare";
import { OAuthError, OAuthProvider, type TokenExchangeCallbackOptions } from "@cloudflare/workers-oauth-provider";
import { createMcpHandler } from "agents/mcp/server";
import { handleAuthorize, homePage } from "./authorize";
import { ChiaApiError, refreshTokens } from "./chia";
import { sentryOptions } from "./sentry";
import { createServer, type Props } from "./tools";

const mcpHandler = createMcpHandler(createServer);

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
    resource: "https://mcp.chia.dongtran.asia/mcp",
    authorization_servers: ["https://mcp.chia.dongtran.asia"],
    resource_name: "Chia Expense Splitter",
  },
  accessTokenTTL: 3600,
  refreshTokenTTL: 365 * 24 * 3600,
  tokenExchangeCallback,
});

export default Sentry.withSentry(sentryOptions, provider);
