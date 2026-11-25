import type { CloudflareOptions, ErrorEvent } from "@sentry/cloudflare";

/** `/api/v1/groups/<uuid>/members` → `/api/v1/groups/:id/members` */
export const routeTemplate = (path: string) => path.split("?")[0]!.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/gi, ":id");

/** Strip everything that could carry credentials (OAuth codes, passwords, tokens) or expense data. */
function scrub<T extends Pick<ErrorEvent, "request" | "user" | "breadcrumbs">>(event: T): T {
  if (event.request) event.request = { method: event.request.method, url: event.request.url?.split("?")[0] };
  delete event.user;
  delete event.breadcrumbs;
  return event;
}

export const sentryOptions = (env: Env): CloudflareOptions => ({
  dsn: env.SENTRY_DSN,
  environment: env.SENTRY_ENVIRONMENT,
  release: `chia-mcp@${env.CF_VERSION_METADATA?.id || "dev"}`,
  tracesSampleRate: 0.2,
  // SDK v11 collects all of this by default. `/authorize` receives passwords and
  // tool calls carry people's expenses, so none of it may leave the Worker.
  dataCollection: {
    userInfo: false,
    cookies: false,
    httpHeaders: false,
    httpBodies: [],
    urlQueryParams: false,
    mcp: { inputs: false, outputs: false },
    genAI: { inputs: false, outputs: false },
    databaseQueryData: false,
    stackFrameVariables: false,
  },
  beforeSend: scrub,
});
