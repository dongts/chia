# Chia service key for Agent Fleet — design

Date: 2026-12-31. Status: approach approved by Don 2026-12-31; the two points under "Decisions taken as defaults" are Claude's picks, not yet confirmed.

## Intent

The Chia group **AhaSlides** (`5c03b65a-5557-4922-b8e5-b238c691ab2f`, 42 members, VND) is used by
the company. People should be able to ask the company's Agent Fleet to read and record expenses in
that group from any Slack channel or DM, with no Chia sign-in. Every change made that way is
recorded in Chia as done by one shared identity, **Agent Fleet**.

## Goals

- Any Agent Fleet task, in any project, has the Chia tools available with no per-person or
  per-channel setup.
- Chia shows "Agent Fleet" as the creator or editor of whatever Fleet changed.
- The credential Fleet holds reaches the AhaSlides group and nothing else.
- The credential can be revoked in one step without touching any person's account.

## Non-goals

- Telling Chia which person asked, as structured data. The requester's name goes into the expense
  description as text (below).
- A general "API keys for users" feature, key management screens in the web app, or scopes finer
  than one group.
- Other groups, or more than one Fleet key at a time (the table allows it; nothing is built for it).

## Anti-goals

- The key must never reach the owner's other groups, create groups, join groups, or use account
  routes (profile edit, link account, merge, admin).
- The key must never appear in a process argument, a committed file, a log, Sentry or Slack.
- No change in behaviour for existing JWT users or the existing OAuth MCP sign-in.

## Constraints

- The live API is the Python Worker in `cloudflare/src/chia_api` on D1. `backend/` is the legacy
  copy and is not changed.
- D1 migrations are additive only.
- Chia records "who did it" as a `group_members.id` (`expenses.created_by`,
  `expense_logs.actor_member_id`, `settlements.created_by`, …), so the service identity must be a
  real user with a member row in the group.
- Fleet's `global-mcp.json` is committed and holds no secrets. Today `ensure-global-mcp.sh` resolves
  a `${VAR}` placeholder only inside a **stdio** server's `env`, and skips a server with a
  placeholder anywhere else (it would land on an argv). An http server with a secret header is
  therefore not possible yet.
- Agent Fleet repos: branch from fresh `origin/main` (local checkouts are hundreds of commits
  behind), work in a worktree under `~/Workspaces/ahaslides/.wt-*`.

## Approaches

| | How | Trade-off | Verdict |
|---|---|---|---|
| A | Bot user in the group + a revocable service key locked to that group; MCP Worker accepts the key as a Bearer; Fleet installs the server globally | Small Chia change, small Fleet installer change; works everywhere at once | **Picked by Don, 2026-12-31** |
| B | Bot user signs in through the existing OAuth flow from a Fleet task | No Chia code, but the login lives in one Slack channel's vault; every other channel must connect again | Rejected: not "right away for everyone" |
| C | Chia tools built into Agent Fleet's own server, which holds the key | Could pass the requester to Chia, but far more Fleet code | Rejected: too much for the gain |

## Design

### 1. Chia API (`cloudflare/src/chia_api`)

**Table** — migration `0003_service_keys.sql`:

```sql
CREATE TABLE service_keys (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  key_hash TEXT NOT NULL UNIQUE,     -- sha256 hex of the full key
  key_prefix TEXT NOT NULL,          -- first 12 chars, for display
  user_id TEXT NOT NULL REFERENCES users(id),
  group_id TEXT NOT NULL REFERENCES groups(id),
  created_at TEXT NOT NULL,
  last_used_at TEXT,
  revoked_at TEXT
);
```

**Key format**: `chia_sk_` + 32 random bytes, base64url. Shown once at creation; only the hash is
stored.

**Authentication** — `auth_context` in `common.py`: a Bearer starting with `chia_sk_` is looked up
by hash. Unknown or revoked → 401. Otherwise `ctx.user` is the key's user and
`ctx.service_key = {id, group_id}`. Anything else goes down the existing JWT path unchanged.

**Group lock**, enforced in one place and closed by default. With a service key, a request is
allowed only when it is one of:

- a route under `/api/v1/groups/{key.group_id}` that one of the MCP tools calls (group read,
  members read, expenses, settlements and suggestions, balances, funds and fund transactions,
  reports). The list is an explicit allowlist of method + route template, kept beside the lock.
- `GET /api/v1/users/me`, `GET /api/v1/groups`, `GET /api/v1/categories`.

Everything else is 403 `This key is limited to one group`. That covers group create, join by invite,
profile edits, auth routes, payment methods and all `/admin` routes without listing them, and inside
the group: `expenses/parse` (it spends LLM money), receipt upload, distributions, group payment
methods and group settings. (My call, from the review: the prefix alone was too wide.)

Inside the group the bot is a plain **member**. With today's role checks a member can add expenses,
settlements and fund transactions for anyone (the group has `allow_log_on_behalf` on), can **edit
any** expense, settlement or fund, and can delete only what it created (or anything, as admin).
The key gets a stricter rule (decision 1 below): with a service key, `PATCH` on an expense,
settlement or fund whose `created_by` is not the bot's member id is 403
`This key can change only what it created`. JWT members are unaffected.

**Managing keys** — superadmin routes in `routes_admin.py` (JWT only):

- `POST /api/v1/admin/service-keys {name, group_id}` creates the key and returns it once. The first
  time for a group it also creates, in the same batch, a user with `display_name = name`, no email
  and no password (it cannot sign in) and an active `member` row in the group. Later keys for the
  same group reuse that user and member, so rotating a key (create new, revoke old) keeps one
  "Agent Fleet" member and the new key can still delete what the old one created. (My call.)
- `GET /api/v1/admin/service-keys` lists id, name, prefix, group, created, last used, revoked.
- `DELETE /api/v1/admin/service-keys/{id}` sets `revoked_at`. The user and member rows stay, so
  history keeps its name.

`last_used_at` is written at most once an hour per key.

### 2. MCP Worker (`cloudflare/mcp`)

- `OAuthProvider` gets `resolveExternalToken`: a token starting with `chia_sk_` is checked with
  `GET /api/v1/groups` over the `CHIA_API` binding (one call; it proves the key and returns the one
  group's id and name, which `/users/me` does not). Valid → props `{userId, chiaToken: <key>,
  service: {groupId, groupName}}` and the resource audience `https://mcp.chia.dongtran.asia/mcp`.
  Invalid → `null` (the usual 401). The tools already send `props.chiaToken` as the Bearer, so they
  work as they are.
- With a service key the server's instructions say: you act as the shared account "Agent Fleet" in
  the group AhaSlides (id given); every person in the company shares it; end the description of
  anything you create with `(via Fleet, asked by <name>)`; never guess a payer or an amount, ask.
  Chia has no notes field on an expense, so the description is where the requester goes.
- `create_group`, `add_member` and `update_member` are not registered for a service-key connection
  (the first is locked out, the other two need owner/admin). The other tools stay.
- The Worker has no test runner, so the resolver is covered by the `curl` checks in the rollout.
- The key is never sent to Sentry (already true for headers).

### 3. Agent Fleet (`fleet-dispatcher`)

- `ensure-global-mcp.sh` learns one new case: an **http** server whose `headers` hold a `${VAR}`
  placeholder. The resolved header values go into the same private 0600 env file used for stdio
  secrets, and the installed entry gets a `headersHelper` that prints them, so no secret reaches an
  argv or `~/.claude.json`. `global-mcp.resolved.json` (read by agy sessions) carries the helper,
  never the value. The existing "skip when the secret is confirmed absent, keep the last good file
  when the read failed" rules apply.
- `global-mcp.json` gains:

  ```json
  "chia": {
    "type": "http",
    "url": "https://mcp.chia.dongtran.asia/mcp",
    "headers": { "Authorization": "Bearer ${CHIA_SERVICE_KEY}" }
  }
  ```

- `CHIA_SERVICE_KEY` is added to SSM `/fleet/_global/env` by hand. Boxes pick it up at their next
  dispatcher start.
- A short capability note for the fleet: what the Chia server is for, that it is one shared account,
  and the "asked by" rule.

### Rollout order

1. Chia API: migration, deploy (`node scripts/cf.mjs python deploy`).
2. Chia MCP Worker: deploy (`npm run deploy`).
3. Create the key with the admin route; test with `curl` against `/mcp` (tools list, `whoami`,
   `list_groups` returns only AhaSlides, `create_group` absent, another group's id → 403).
4. Put the key in SSM.
5. Merge the fleet-dispatcher PR; restart one box; check a task there can list AhaSlides expenses;
   then let the rest pick it up.

Undo: revoke the key (instant), and remove `chia` from `global-mcp.json` (add it to `removeServers`).

### Tests

- API: key accepted, revoked key 401, unknown key 401; each lock rule (own group allowed, other
  group 403, `POST /groups` 403, join 403, `/admin` 403, `PATCH /users/me` 403); bot creates an
  expense paid by another member and `created_by` is the bot's member id; bot can edit its own expense and gets 403 editing another member's expense, settlement or fund; rotation keeps one bot member; JWT behaviour unchanged; admin create/list/revoke.
- MCP Worker: typecheck; a unit test of the external-token resolver if the repo's setup allows,
  otherwise the `curl` checks in the rollout.
- fleet-dispatcher: a hermetic test beside `tests/test-*.sh` that an http server with a header
  placeholder installs with a helper and no secret in the JSON, is skipped when the secret is absent,
  and that a placeholder in a `url` or `args` is still refused.

## Decisions taken as defaults

Don was asked both and answered only "go with the service key", so these are Claude's picks:

1. The key cannot edit expenses, settlements or funds the bot did not create (key-only rule above).
2. "Agent Fleet" is an ordinary, visible member of the group in this version (member list,
   balances, payer pickers, "Select all" on the split screen). No "service member" flag, no web or
   Android change. If it is given a share by mistake, the expense is edited.

## Accepted risk

Anyone who can give Agent Fleet a task can add expenses and settlements in a group that tracks real
money, without a Chia account. The brakes are: member role only, one group only, the "asked by"
text, Chia's own notifications to the members involved, and one-step revocation. Don accepted this on
2026-12-31. The company fleet will also depend on a personally hosted service
(`mcp.chia.dongtran.asia`).

## Left to the builder

- Exact wiring of the lock (middleware against the route path, or a check inside `auth_context`),
  as long as it is one place and closed by default.
- How `headersHelper` reads the env file (a new small script or a mode of `bin/mcp-env-exec.sh`).
- First version is **claude sessions only** (my call): `agy/config.py` drops http servers that have
  headers and `mcp-call.py` has no mode for global servers, so `chia` is left out of the file agy
  reads, and codex/agy support is a later change.
- Prove first that `claude mcp add-json --scope user` keeps a `headersHelper` entry as written; the
  only precedent passes it through `--mcp-config`.
- `schema_meta.SCHEMA` needs the new table by hand.
- Wording of the service instructions and the fleet capability note.
