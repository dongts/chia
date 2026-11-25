import * as Sentry from "@sentry/capacitor";
import * as SentryReact from "@sentry/react";
import { isAxiosError } from "axios";
import { Capacitor } from "@capacitor/core";

/**
 * Error monitoring for the web app and the Android shell (JS errors everywhere,
 * plus native crashes on Android). Only built-in production bundles report.
 *
 * Privacy: expenses and people's details must not leave the app, so request and
 * response bodies, headers, query strings and invite codes are never attached.
 */

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

/** Drop query/hash and the parts of a path that identify or grant access to something. */
export function cleanUrl(url: string): string {
  return url
    .replace(/[?#].*$/, "")
    .replace(/\/(join|preview)\/[^/]+/g, "/$1/:code")
    .replace(/\/uploads\/[^/]+/g, "/uploads/:file")
    .replace(UUID, ":id");
}

/** Spans and events carry URLs in many fields; clean every URL-like string. */
function cleanData(data: Record<string, unknown> | undefined) {
  if (!data) return;
  for (const [key, value] of Object.entries(data)) {
    if (/query|fragment/.test(key)) delete data[key];
    else if (typeof value === "string" && value.includes("/")) data[key] = cleanUrl(value);
  }
}

function initSentry() {
  const dsn = import.meta.env.VITE_SENTRY_DSN;
  if (!dsn || !import.meta.env.PROD) return;

  Sentry.init(
    {
      dsn,
      release: __SENTRY_RELEASE__,
      dist: __SENTRY_DIST__ || undefined,
      environment: import.meta.env.VITE_DEPLOYMENT === "preview" ? "preview" : "production",
      tracesSampleRate: 0.2,
      // Server traces are not recorded, so no trace headers are added to API calls.
      tracePropagationTargets: [],
      integrations: [SentryReact.browserTracingIntegration({ enableInp: false, beforeStartSpan: (o) => ({ ...o, name: cleanUrl(o.name) }) })],
      dataCollection: { userInfo: false, cookies: false, httpHeaders: false, httpBodies: [], urlQueryParams: false },
      // Browser noise that no code change can fix.
      ignoreErrors: ["ResizeObserver loop", /^AbortError/],
      beforeSend(event) {
        if (event.request) event.request = event.request.url ? { url: cleanUrl(event.request.url) } : undefined;
        if (event.transaction) event.transaction = cleanUrl(event.transaction);
        return event;
      },
      beforeSendTransaction(event) {
        if (event.request) event.request = event.request.url ? { url: cleanUrl(event.request.url) } : undefined;
        if (event.transaction) event.transaction = cleanUrl(event.transaction);
        cleanData(event.contexts?.trace?.data);
        for (const span of event.spans ?? []) {
          if (span.description) span.description = cleanUrl(span.description);
          cleanData(span.data);
        }
        return event;
      },
      beforeBreadcrumb(crumb) {
        if (crumb.category === "console") return null; // may contain response data
        // Labels such as aria-label can hold member names or amounts.
        if (crumb.category?.startsWith("ui.")) crumb.message = crumb.message?.replace(/\[[^\]]*\]/g, "");
        for (const key of ["url", "from", "to"]) {
          if (typeof crumb.data?.[key] === "string") crumb.data[key] = cleanUrl(crumb.data[key]);
        }
        return crumb;
      },
    },
    SentryReact.init,
  );
  SentryReact.setTag("platform", Capacitor.getPlatform());
}

// On import, so main.tsx can start reporting before any other module runs.
initSentry();

/** Options for React's createRoot: report render errors React would only log. */
export const reactErrorHandlers = {
  onUncaughtError: SentryReact.reactErrorHandler(),
  onCaughtError: SentryReact.reactErrorHandler(),
  onRecoverableError: SentryReact.reactErrorHandler(),
};

/** Only the opaque account id, never email or name. */
export function setSentryUser(id: string | null) {
  SentryReact.setUser(id ? { id } : null);
}

/**
 * Screens catch API failures and show a toast, so Sentry would never see them.
 * Reports faults only: 5xx, 422 (we sent something the API rejects as malformed)
 * and requests that got no answer while the device was online.
 */
export function reportApiError(error: unknown) {
  if (!isAxiosError(error) || error.code === "ERR_CANCELED") return;
  const status = error.response?.status;
  if (status ? status < 500 && status !== 422 : !navigator.onLine) return;

  const method = (error.config?.method ?? "get").toUpperCase();
  const route = cleanUrl(error.config?.url ?? "");
  const kind = status ? String(status) : (error.code ?? "ERR_NETWORK");

  // A fresh error: AxiosError carries the request config, including the access token.
  const report = new Error(`${kind} ${method} ${route}`);
  report.name = "ApiError";
  SentryReact.captureException(report, {
    level: status && status >= 500 ? "error" : "warning",
    fingerprint: ["api-error", method, route, kind],
    tags: { "http.status": kind, route: `${method} ${route}` },
    contexts: status === 422 ? { validation: validationContext(error.response?.data) } : undefined,
  });
}

/** FastAPI 422 details: which field and which rule, never the submitted value. */
function validationContext(data: unknown): Record<string, unknown> {
  const detail = (data as { detail?: unknown } | null)?.detail;
  if (!Array.isArray(detail)) return {};
  return {
    fields: detail.slice(0, 5).map((d: { loc?: unknown[]; type?: string }) => `${(d?.loc ?? []).join(".")}: ${d?.type ?? ""}`),
  };
}
