/** Thin client for the Chia API, reached through the `CHIA_API` service binding. */

export class ChiaApiError extends Error {
  constructor(
    public status: number,
    public detail: string,
  ) {
    super(`Chia API error ${status}: ${detail}`);
  }
}

type Query = Record<string, string | number | boolean | undefined | null>;

export interface ChiaTokens {
  access_token: string;
  refresh_token?: string;
}

export interface ChiaUser {
  id: string;
  email?: string | null;
  display_name?: string | null;
}

function buildUrl(env: Env, path: string, query?: Query): string {
  const url = new URL(path, env.CHIA_API_ORIGIN);
  for (const [k, v] of Object.entries(query ?? {})) {
    if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, String(v));
  }
  return url.toString();
}

async function readDetail(res: Response): Promise<string> {
  const text = await res.text();
  try {
    const body = JSON.parse(text);
    const detail = body?.detail ?? body;
    return typeof detail === "string" ? detail : JSON.stringify(detail);
  } catch {
    return text.slice(0, 500) || res.statusText;
  }
}

export async function chiaFetch(
  env: Env,
  method: string,
  path: string,
  opts: { token?: string; query?: Query; body?: unknown; clientIp?: string | null } = {},
): Promise<unknown> {
  const headers = new Headers({ accept: "application/json" });
  if (opts.token) headers.set("authorization", `Bearer ${opts.token}`);
  if (opts.body !== undefined) headers.set("content-type", "application/json");
  // The API rate-limits by cf-connecting-ip; pass the real caller's address through.
  if (opts.clientIp) headers.set("cf-connecting-ip", opts.clientIp);
  const res = await env.CHIA_API.fetch(
    new Request(buildUrl(env, path, opts.query), {
      method,
      headers,
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    }),
  );
  if (!res.ok) throw new ChiaApiError(res.status, await readDetail(res));
  if (res.status === 204) return null;
  const text = await res.text();
  return text ? JSON.parse(text) : null;
}

export const loginWithPassword = (env: Env, email: string, password: string, clientIp: string | null) =>
  chiaFetch(env, "POST", "/api/v1/auth/login", { body: { email, password }, clientIp }) as Promise<ChiaTokens>;

export const loginWithGoogle = (env: Env, credential: string, clientIp: string | null) =>
  chiaFetch(env, "POST", "/api/v1/auth/google", { body: { credential }, clientIp }) as Promise<ChiaTokens>;

export const refreshTokens = (env: Env, refreshToken: string) =>
  chiaFetch(env, "POST", "/api/v1/auth/refresh", { body: { refresh_token: refreshToken } }) as Promise<ChiaTokens>;

export const currentUser = (env: Env, token: string) =>
  chiaFetch(env, "GET", "/api/v1/users/me", { token }) as Promise<ChiaUser>;

export async function googleClientId(env: Env): Promise<string | null> {
  try {
    const cfg = (await chiaFetch(env, "GET", "/api/v1/auth/config")) as { google_client_id?: string };
    return cfg.google_client_id || null;
  } catch {
    return null;
  }
}
