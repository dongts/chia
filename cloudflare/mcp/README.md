# chia-mcp — MCP server on Cloudflare Workers

Remote MCP server for Claude.ai / Claude Code at **https://mcp.chia.dongtran.asia/mcp**.
Replaces `backend/mcp_server` (Python/FastMCP on the old Hetzner VPS).

- `src/index.ts` — `OAuthProvider` (OAuth 2.1 + dynamic client registration, state in KV `OAUTH_KV`)
  wrapping a stateless `createMcpHandler` (streamable HTTP, no Durable Object).
- `src/authorize.ts` — `/authorize` consent + Chia sign-in (email/password or Google). The Chia JWT
  is stored, encrypted, in the grant `props`; it is rotated via `/auth/refresh` on MCP token refresh
  when within 30 days of expiry.
- `src/tools.ts` — 28 tools, thin wrappers over `/api/v1/...`.
- `src/chia.ts` — API client over the `CHIA_API` service binding to the `chia` Worker.

```bash
npm ci
npm run typecheck                                  # wrangler types && tsc
npm run deploy                                     # bundle, upload source maps to Sentry, deploy
```

Smoke test: `curl https://mcp.chia.dongtran.asia/health`; `POST /mcp` without a token must return 401
with a `www-authenticate` header pointing at `/.well-known/oauth-protected-resource/mcp`.
