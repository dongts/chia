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

## Service key

A service key (`chia_sk_…`) lets a shared bot account use `/mcp` without an OAuth sign-in: send it as
`Authorization: Bearer`. It is locked to one group, can change or delete only what it created, and the
server then offers no `create_group`, `add_member` or `update_member`. A Chia superadmin creates it
with `POST https://api.chia.dongtran.asia/api/v1/admin/service-keys` `{"name", "group_id"}` (the key
is shown once) and revokes it with `DELETE …/admin/service-keys/{id}`. Smoke checks, with the key in
a `0600` file (passed on stdin, so it stays out of the process list and shell history):

```bash
mcp() {  # usage: mcp <method> [params-json]
  printf 'Authorization: Bearer %s\n' "$(cat "$KEY_FILE")" | curl -sS -i https://mcp.chia.dongtran.asia/mcp \
    -H @- -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' \
    -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"$1\",\"params\":${2:-{\}}}"
}
mcp initialize '{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"smoke","version":"1"}}'
mcp tools/list                                     # no create_group / add_member / update_member
mcp tools/call '{"name":"list_groups","arguments":{}}'   # exactly the key's group
mcp tools/call '{"name":"get_group","arguments":{"group_id":"<another group id>"}}'   # error 403
```

Then create one small expense, check that `created_by` is the bot's member, and delete it. A revoked
key gets 401 from the Worker.

## Smoke test

`curl https://mcp.chia.dongtran.asia/health`; `POST /mcp` without a token must return 401
with a `www-authenticate` header pointing at `/.well-known/oauth-protected-resource/mcp`.
