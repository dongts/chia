# Agent Fleet Service Key Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let every Agent Fleet task use Chia's MCP tools on the AhaSlides group as one shared "Agent Fleet" identity, with a revocable key locked to that group and no sign-in.

**Architecture:** The Chia API learns a second Bearer type (`chia_sk_…`) that resolves to a bot user and is confined to an allowlist of routes in one group. The MCP Worker accepts that key in place of an OAuth token. Agent Fleet installs the server on every box from `global-mcp.json`, with the key read from SSM through a `headersHelper`.

**Tech Stack:** Python Workers + FastAPI + D1 (`cloudflare/src/chia_api`), TypeScript Worker with `@cloudflare/workers-oauth-provider` 1.2.4 (`cloudflare/mcp`), bash + python3 (`fleet-dispatcher`).

**Spec:** `docs/superpowers/specs/2026-12-31-fleet-service-key-design.md` (this repo, branch `feat/fleet-service-key`).

## Global Constraints

- Chia work happens in the worktree `/home/zuzu/Workspaces/personal/chia/.worktrees/fleet-service-key`, branch `feat/fleet-service-key`. Never touch the main checkout (it has unrelated uncommitted work) or `backend/` (legacy).
- Fleet work happens in a new worktree `~/Workspaces/ahaslides/.wt-dispatcher-chia-mcp` cut from fresh `origin/main` of `fleet-dispatcher`. Commit and push early.
- D1 migrations are additive only.
- Key format: `chia_sk_` + 32 random bytes base64url. Only `sha256` hex is stored. The key never appears in an argv, a committed file, a log, Sentry or Slack.
- JWT users and the OAuth MCP sign-in behave exactly as before.
- Chia tests: `PYTHONPATH=cloudflare/src backend/venv/bin/pytest cloudflare/tests -q` from the worktree root (the venv lives in the main checkout: `/home/zuzu/Workspaces/personal/chia/backend/venv/bin/pytest`).
- Group id: `5c03b65a-5557-4922-b8e5-b238c691ab2f`. Bot display name: `Agent Fleet`. SSM variable: `CHIA_SERVICE_KEY`. Fleet server name: `chia`.
- Deploys, the key creation, the SSM write and merging are done only with Don's go-ahead at that step.

## Review Focus

1. A service key whose group was soft-deleted, or whose bot member was deactivated: every call must fail cleanly (403/404), never fall through to another group. → Task 2 test.
2. A Bearer that starts with `chia_sk_` but is malformed, empty after the prefix, or very long: 401, no 500, no DB error. → Task 1 test.
3. A request under the allowed group whose path carries a **different** id in a second segment (an expense, fund or member id from another group): the existing `record(...)` group check must still refuse it. → Task 2 test.
4. Rotation while Fleet is live: old key revoked mid-session returns 401 on the next call and the MCP Worker reports "reconnect", not a crash. → Task 5 curl check.
5. The fleet box has no `CHIA_SERVICE_KEY` yet (SSM not written): `chia` is skipped with one log line and every other global server still installs. → Task 6 test.

---

## Part 1 — Chia API

### Task 1: Service-key table and authentication

**Files:**
- Create: `cloudflare/migrations/0003_service_keys.sql`
- Create: `cloudflare/src/chia_api/service_keys.py`
- Modify: `cloudflare/src/chia_api/schema_meta.py` (add `service_keys`), `cloudflare/src/chia_api/common.py` (`Context`, `auth_context`)
- Test: `cloudflare/tests/test_service_keys.py` (reuse the sqlite fixture pattern of `tests/test_finance_routes.py::finance_api`)

**Interfaces — Produces:**
- Table `service_keys(id, name, key_hash UNIQUE, key_prefix, user_id, group_id, created_at, last_used_at, revoked_at)` exactly as in the spec.
- `service_keys.KEY_PREFIX = 'chia_sk_'`
- `service_keys.new_key() -> tuple[str, str, str]` → `(key, key_hash, key_prefix)`; `key_prefix` is the first 12 chars.
- `service_keys.hash_key(key: str) -> str` (sha256 hex).
- `async service_keys.resolve(db, token: str) -> dict | None` → the live (not revoked) row, or `None`. Writes `last_used_at` only when it is null or older than 1 hour.
- `Context.service_key: dict | None = None` holding `{'id', 'group_id'}`.

- [ ] **Step 1: Failing tests** in `test_service_keys.py`:
  - `test_valid_key_authenticates_as_its_user`: `GET /api/v1/users/me` with the key → 200, `id` is the bot user's.
  - `test_revoked_key_is_401`, `test_unknown_key_is_401`.
  - `test_malformed_keys_are_401` parametrised over `'chia_sk_'`, `'chia_sk_' + 'x'*5000`, `'chia_sk_ü'` → 401 each.
  - `test_jwt_still_works`: an ordinary access token → 200 and `ctx.service_key` path untouched.
  - `test_last_used_written_at_most_hourly`: two calls in a row change `last_used_at` once.
- [ ] **Step 2:** Run `…/pytest cloudflare/tests/test_service_keys.py -q` → fails (no table/module).
- [ ] **Step 3:** Write the migration, the `schema_meta` entry (no numeric/boolean/json columns) and `service_keys.py`.
- [ ] **Step 4:** In `auth_context`, before the JWT decode: a token starting with `KEY_PREFIX` goes to `service_keys.resolve`; `None` → `HTTPException(401,'Invalid token')`; otherwise load `ctx.user` from the row's `user_id` (missing → 401), set `ctx.service_key` and `request.scope['chia_user_id']`.
- [ ] **Step 5:** Run the file, then the whole suite → all pass.
- [ ] **Step 6:** Commit `feat(api): service keys authenticate as a bot user`.

### Task 2: Group lock and own-records edit rule

**Files:**
- Modify: `cloudflare/src/chia_api/service_keys.py`, `common.py` (`auth_context`, `admin_context`), `finance_expenses.py` (`update_expense`), `finance_settlements.py` (`update_settlement`), `finance_funds.py` (the fund `PATCH`)
- Test: `cloudflare/tests/test_service_keys.py`

**Interfaces — Produces:**
- `service_keys.ALLOWED: frozenset[tuple[str, str]]` of `(method, route template)`, exactly:

```python
G = '/api/v1/groups/{group_id}'
ALLOWED = frozenset({
    ('GET', '/api/v1/users/me'), ('GET', '/api/v1/groups'), ('GET', '/api/v1/categories'),
    ('GET', G), ('GET', G + '/members'), ('GET', G + '/categories'),
    ('GET', G + '/expenses'), ('POST', G + '/expenses'),
    ('GET', G + '/expenses/{expense_id}'), ('PATCH', G + '/expenses/{expense_id}'), ('DELETE', G + '/expenses/{expense_id}'),
    ('GET', G + '/balances'), ('GET', G + '/settlements'), ('POST', G + '/settlements'), ('GET', G + '/settlements/suggested'),
    ('GET', G + '/funds'), ('POST', G + '/funds'),
    ('GET', G + '/funds/{fund_id}'), ('PATCH', G + '/funds/{fund_id}'), ('DELETE', G + '/funds/{fund_id}'),
    ('GET', G + '/funds/{fund_id}/transactions'), ('POST', G + '/funds/{fund_id}/transactions'),
    ('DELETE', G + '/funds/{fund_id}/transactions/{transaction_id}'),
    ('GET', G + '/reports/summary'), ('GET', G + '/reports/member/{member_id}'),
})
```

- `service_keys.check_route(request, key: dict) -> None`: raises `HTTPException(403,'This key is limited to one group')` unless `(request.method, request.scope['route'].path)` is in `ALLOWED` and, when the template has `{group_id}`, `request.path_params['group_id']` equals `key['group_id']` (compare as lowercase strings). Called from `auth_context` right after the key resolves.
- `common.require_own_record(ctx, current: dict, row: dict) -> None`: when `ctx.service_key` is set and `row['created_by'] != current['id']`, raises `HTTPException(403,'This key can change only what it created')`. No-op for JWT.

- [ ] **Step 1: Failing tests:**
  - `test_allowlist_matches_registered_routes`: every entry of `ALLOWED` is a route the app registers (guards against a typo silently locking a tool out).
  - `test_key_allowed_in_own_group`: `GET` group, members, expenses, balances → 200.
  - `test_key_refused_elsewhere` parametrised → 403: another group's `GET …/expenses`; `POST /api/v1/groups`; `POST /api/v1/groups/join/{code}`; `PATCH /api/v1/users/me`; `GET /api/v1/admin/stats`; own group `POST …/expenses/parse`; own group `POST …/distributions`; own group `PATCH` on the group itself; own group `POST …/members`.
  - `test_key_cannot_reach_other_groups_record_through_own_group_path`: own group id + an expense id from a second group → 404.
  - `test_key_with_deleted_group_or_inactive_member`: soft-delete the group → 404; reactivate, deactivate the bot member → 403.
  - `test_bot_logs_expense_for_another_member`: `paid_by` = another member → 200, `created_by` = bot member id.
  - `test_bot_edits_own_but_not_others`: `PATCH` own expense → 200; another member's expense, settlement and fund → 403 with the exact message.
  - `test_member_jwt_can_still_edit_others_expense` → 200 (behaviour unchanged).
- [ ] **Step 2:** Run → fail.
- [ ] **Step 3:** Implement `ALLOWED`, `check_route`, the call in `auth_context`; make `admin_context` raise 403 when `ctx.service_key` is set; add `require_own_record` and call it in the three `PATCH` handlers right after the row is loaded.
- [ ] **Step 4:** Run the file and the whole suite → pass.
- [ ] **Step 5:** Commit `feat(api): lock a service key to one group and to its own edits`.

### Task 3: Admin routes to create, list and revoke keys

**Files:**
- Modify: `cloudflare/src/chia_api/routes_admin.py`, `cloudflare/tests/test_reports_admin_misc.py` (its expected-routes set, if it has one)
- Test: `cloudflare/tests/test_service_keys.py`

**Interfaces — Produces** (all under `admin_context`, JWT superadmin only):
- `POST /api/v1/admin/service-keys` body `{name: str (1–60), group_id: uuid}` → `201 {id, name, key, key_prefix, group_id, user_id, member_id}`. If any earlier key exists for `group_id` (revoked or not), reuse its `user_id` and that user's member row; otherwise create user (`display_name=name`, no email, no password, `is_verified` false) and an active `member` row in one `db.batch`, using the same member-row helper `routes_groups.py` uses (around line 225) and a `log_member_command` entry.
- `GET /api/v1/admin/service-keys` → list of `{id, name, key_prefix, group_id, user_id, created_at, last_used_at, revoked_at}`; never the hash.
- `DELETE /api/v1/admin/service-keys/{key_id}` → sets `revoked_at` if null; `{ok: true}`; unknown id → 404.

- [ ] **Step 1: Failing tests:** `test_admin_creates_key_with_bot_member` (user has no email, member role `member`, returned key authenticates); `test_second_key_reuses_bot_member` (member count unchanged; new key can delete an expense the old key created); `test_list_hides_hash_and_key`; `test_revoke_then_401`; `test_non_admin_and_service_key_cannot_manage_keys` (403); `test_create_for_unknown_group_404`.
- [ ] **Step 2:** Run → fail. **Step 3:** Implement. **Step 4:** Whole suite passes.
- [ ] **Step 5:** Commit `feat(admin): create, list and revoke service keys`.

## Part 2 — MCP Worker

### Task 4: Accept the service key on `/mcp`

**Files:**
- Modify: `cloudflare/mcp/src/index.ts`, `cloudflare/mcp/src/tools.ts`, `cloudflare/mcp/README.md`

**Interfaces:**
- Consumes: the API accepts `Authorization: Bearer chia_sk_…` (Task 1–2); `GET /api/v1/groups` returns the key's single group.
- Produces: `Props.service?: { groupId: string; groupName: string }`.

- [ ] **Step 1:** In `index.ts` add `resolveExternalToken` to the `OAuthProvider` options: token not starting with `chia_sk_` → `null`. Otherwise call `chiaFetch(env,'GET','/api/v1/groups',{token})`; a `ChiaApiError` 401/403 or an empty list → `null`; other errors rethrow. Return `{ props: { userId: 'service', chiaToken: token, service: { groupId, groupName } }, audience: 'https://mcp.chia.dongtran.asia/mcp' }`.
- [ ] **Step 2:** In `tools.ts` `createServer()`, read `getMcpAuthContext()?.props`. When `props.service` is set: use these instructions, and do not register `create_group`, `add_member`, `update_member`.

```
You act as "Agent Fleet", one shared Chia account that everyone in the company uses, in the group
"<groupName>" (group_id <groupId>). It is the only group you can reach. Use list_members to find
member IDs and list_categories for category IDs. End the description of anything you create with
"(via Fleet, asked by <name of the person who asked>)". Never guess who paid, who shares, or an
amount: ask. You can change or delete only entries this account created. Amounts are in the group
currency unless currency_code is given.
```

- [ ] **Step 3:** `npm ci && npm run typecheck` in `cloudflare/mcp` → no errors.
- [ ] **Step 4:** README: one paragraph on the service key (what it is, that it is created with the admin route, the `curl` smoke checks of Task 5).
- [ ] **Step 5:** Commit `feat(mcp): accept a group-locked service key`.

### Task 5: Deploy Chia and prove the key (needs Don's go-ahead)

- [ ] **Step 1:** Apply migration `0003` to production D1 and deploy the API the way `cloudflare/README.md` "Rebuild and redeploy" describes (`node scripts/cf.mjs python deploy`). Check `GET https://api.chia.dongtran.asia/api/v1/auth/config` still answers.
- [ ] **Step 2:** `npm run deploy` in `cloudflare/mcp`; `curl https://mcp.chia.dongtran.asia/health` → `{"status":"ok"}`; `POST /mcp` with no token still 401.
- [ ] **Step 3:** Don creates the key (superadmin JWT) with `POST /api/v1/admin/service-keys {"name":"Agent Fleet","group_id":"5c03b65a-5557-4922-b8e5-b238c691ab2f"}`. The key goes straight into a 0600 file, never the terminal scrollback or chat.
- [ ] **Step 4:** With the key from that file, against `https://mcp.chia.dongtran.asia/mcp` (JSON-RPC `initialize`, `tools/list`, `tools/call`): tool list has no `create_group`/`add_member`/`update_member`; `list_groups` returns only AhaSlides; `get_group` with another group's id → error 403; create one expense "Fleet key test (via Fleet, asked by Don)" of 1,000 VND paid by Don split to Don only, see `created_by` is the Agent Fleet member, then delete it.
- [ ] **Step 5:** Create a second key, revoke it, call `tools/call` with it → 401 from the Worker.

## Part 3 — Agent Fleet (`fleet-dispatcher`)

### Task 6: http servers with a secret header in `global-mcp.json`

**Files** (worktree `.wt-dispatcher-chia-mcp`):
- Modify: `ensure-global-mcp.sh`, `bin/mcp-env-exec.sh` (new `--headers` mode) or a new `bin/mcp-env-headers.sh`, `global-mcp.json`, the doc that describes `global-mcp.json` (`README.md`/`SETUP.md`, wherever the stdio rule is written)
- Test: `tests/test-global-mcp-headers.sh` (hermetic, same style as `tests/test-ensure-global-gdrive.sh`: stub `claude`, `aws`, temp `HOME` and `FLEET_STATE_DIR`)

**Interfaces — Produces:**
- For a server with `"type":"http"` whose `headers` values contain `${VAR}`: the resolved values are written to `$FLEET_STATE_DIR/mcp-env/<name>.env` as `HEADER_<n>=<Header-Name>: <value>` lines (0600), and the installed entry is `{type, url, headersHelper: "<abs path to helper> <env file>"}` with no `headers` key holding a secret. Header values without a placeholder stay in `headers`.
- The helper prints one JSON object `{"<Header-Name>": "<value>", …}` and exits 0; unreadable file → exit 1, nothing printed.
- A placeholder in `url`, `args` or `command` is still refused. Absent secret → skipped, saved file blanked; failed read → last good file kept (the existing rules).
- `global-mcp.resolved.json` leaves `chia` out (agy drops header servers; a helper entry would be written as a bare URL).
- `global-mcp.json` gains the `chia` entry exactly as in the spec.

- [ ] **Step 1 (spike, 10 minutes, before any code):** on this machine with a throwaway name, run `claude mcp add-json zz-helper-test '{"type":"http","url":"https://example.invalid/mcp","headersHelper":"/bin/echo {}"}' --scope user`, read the entry back from `~/.claude.json`, then `claude mcp remove zz-helper-test --scope user`. If `headersHelper` is not stored as written, stop and switch this task to a stdio bridge (`bin/mcp-env-exec.sh <env file> npx -y mcp-remote <url> --header "Authorization:${CHIA_AUTH}"`, where `mcp-remote` expands the variable itself and the installer allows that one placeholder form); tell Don before continuing.
- [ ] **Step 2: Failing tests:** secret present → entry has `headersHelper`, the JSON passed to the `claude` stub and the resolved file contain no secret, env file is 0600, helper prints the right JSON; secret confirmed absent → `chia` skipped with one WARN and `atlassian` still installed; SSM read failed with a good earlier file → kept; placeholder in `url` → refused; re-run with the same secret → "unchanged", no `claude mcp` write; `chia` absent from `global-mcp.resolved.json`.
- [ ] **Step 3:** Run `bash tests/test-global-mcp-headers.sh` → fails.
- [ ] **Step 4:** Implement in the python block of `ensure-global-mcp.sh` and the helper. Keep to the file's rules: `python3 -c` form, never a here-doc inside `$( )`; bash 3.2 compatible.
- [ ] **Step 5:** Test passes; run the repo's full test entry point (see its `CLAUDE.md`) → no regressions; `./ensure-global-mcp.sh --dry-run` with `CHIA_SERVICE_KEY=x` prints "would install 'chia'".
- [ ] **Step 6:** Add a short capability note where the fleet documents its global servers: what `chia` is for, that it is one shared account in the AhaSlides group, the "asked by" rule, claude sessions only for now.
- [ ] **Step 7:** Commit, push, open the PR against `main` using the repo's PR template. Do not merge.

### Task 7: Roll out (needs Don's go-ahead at each step)

- [ ] **Step 1:** Add `CHIA_SERVICE_KEY=<key>` to SSM `/fleet/_global/env` (read the current value, append, write back; the key is piped from the 0600 file). Delete the local file afterwards.
- [ ] **Step 2:** After the PR is merged and one box has restarted its dispatcher: its `dispatch.log` shows `chia` installed; a Fleet DM task asked "list the last 3 expenses in the Chia AhaSlides group" answers correctly.
- [ ] **Step 3:** From a different Slack channel, ask Fleet to add a 1,000 VND test expense; check in Chia that the creator is Agent Fleet and the description ends with "(via Fleet, asked by …)"; ask Fleet to delete it.
- [ ] **Step 4:** Tell Don it is live, with the undo: `DELETE /api/v1/admin/service-keys/{id}` (instant), and `chia` moved to `removeServers` in `global-mcp.json`.
