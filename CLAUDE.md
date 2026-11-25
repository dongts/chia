# Chia — Expense Splitter (Tricount-like)

## Commands

```bash
# Backend (from backend/)
source venv/bin/activate
pip install -r requirements.txt
uvicorn app.main:app --reload          # Dev server on :8000
alembic upgrade head                   # Run migrations
alembic revision --autogenerate -m ""  # Create migration
pytest tests/ -v                       # Tests (needs chia_test DB)

# Frontend (from frontend/)
npm install
npm run dev       # Vite dev server on :5173
npm run build     # Production build → dist/
npm run lint      # ESLint

# Android APK (Capacitor; see docs/android.md for toolchain setup)
scripts/build-android.sh           # Debug APK → frontend/android/app/build/outputs/apk/debug/
scripts/build-android.sh release   # Signed release APK (needs CHIA_ANDROID_* env)

# Docker
docker compose up -d                   # Dev (hot-reload)
docker compose -f docker-compose.prod.yml up -d  # Prod (Caddy + HTTPS)
```

## Architecture

```
backend/app/
  api/v1/         # FastAPI route handlers (auth, groups, expenses, settlements, etc.)
  models/         # SQLAlchemy async ORM models (UUID PKs, Mapped[] types)
  schemas/        # Pydantic request/response models
  services/       # Business logic (debt_simplifier, split_calculator, file_storage)
  core/           # Security (JWT), permissions (role-based), exceptions
  config.py       # pydantic-settings, env prefix CHIA_
  database.py     # Async engine + session (asyncpg)
  main.py         # App entry point, lifespan seeds categories

backend/mcp_server/  # Legacy Python MCP server (superseded by cloudflare/mcp)
cloudflare/mcp/      # MCP server Worker `chia-mcp` → https://mcp.chia.dongtran.asia/mcp
backend/migrations/  # Alembic versions

frontend/android/    # Capacitor Android project (generated, committed)
frontend/src/
  native.ts       # Capacitor helpers (isNative, Android back button)
  api/            # Axios client with auto token refresh
  store/          # Zustand stores (auth, notifications)
  pages/          # Route components
  components/     # Reusable UI (layouts, etc.)
  types/          # TypeScript types
```

## Stack

- **Backend:** Python 3.12, FastAPI, SQLAlchemy 2.0 (async), asyncpg, Alembic
- **Frontend:** React 19, TypeScript, Vite 8, Tailwind CSS 4, Zustand
- **Database:** PostgreSQL 16 (UUID PKs, Numeric(12,2) for money)
- **Auth:** JWT (access + refresh tokens), Google OAuth, guest mode (device_id)
- **Deployment:** Docker Compose + Caddy (auto-HTTPS), or Railway/Vercel/Supabase
- **Android:** Capacitor 7 wrapping the web bundle (`vite build --mode android`, API URL from `frontend/.env.android`)

## Code Conventions

- Backend: async/await everywhere, FastAPI Depends() for DI, snake_case
- Frontend: functional components + hooks, PascalCase components, camelCase vars
- All datetimes UTC (DateTime(timezone=True))
- Amounts as Decimal, never float
- Roles: owner > admin > member (checked via permissions.py)
- Split types: equal, exact, percentage, shares
- 4 custom exceptions: NotFound, Forbidden, BadRequest, Unauthorized

## Sentry (org `zuzutran`)

| Project | Covers | Code |
| --- | --- | --- |
| `chia-frontend` | Web + Android (JS and native crashes) | `frontend/src/sentry.ts`, `frontend/vite.config.ts` |
| `chia` | Python API Worker | `cloudflare/src/sentry_lite.py` (no SDK: Pyodide has no threads/sockets) |
| `chia-mcp` | MCP Worker | `cloudflare/mcp/src/sentry.ts`, `cloudflare/mcp/deploy.mjs` |

- Builds read `SENTRY_AUTH_TOKEN` from the environment or `../.env` to upload source maps; DSNs are public.
- Never send bodies, headers, query strings, invite codes, names, emails or amounts.
- Screens catch API errors, so `reportApiError` in the axios client is what reports them (5xx, 422, no response).
- `@sentry/react` must be the exact version `@sentry/capacitor` pins.
- `npm run android:sync` leaves the Android bundle in `frontend/dist`: rebuild the web bundle before deploying `chia`.

## Key Gotchas

- `entrypoint.sh` auto-runs `alembic upgrade head` — no manual migration step in Docker
- CHIA_CORS_ORIGINS must exactly match frontend domain
- USE_CONNECTION_POOLER=true required for Supabase/PgBouncer (disables prepared statements)
- JWT tokens expire after 1 year; refresh tokens after 365 days
- Guest users tracked by device_id, upgradeable to verified accounts
- System categories auto-seeded on first startup via lifespan hook
- File uploads: local dir by default, Cloudflare R2 if CHIA_R2_BUCKET_NAME is set
- Frontend service worker only registered in production, and never inside the Capacitor app
- Native app hides Google sign-in (GIS is blocked in WebViews); HTTP goes through CapacitorHttp so no CORS entry is needed for it
- No backend linter configured (consider adding ruff)
- Test coverage is minimal (auth, split_calculator, debt_simplifier only)
