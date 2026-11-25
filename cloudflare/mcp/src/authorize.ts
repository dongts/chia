/** `/authorize`: a combined consent + Chia sign-in page (email/password or Google). */
import * as Sentry from "@sentry/cloudflare";
import type { ConsentDescription, OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import { ChiaApiError, currentUser, googleClientId, loginWithGoogle, loginWithPassword, type ChiaTokens } from "./chia";
import type { Props } from "./tools";

type AuthEnv = Env & { OAUTH_PROVIDER: OAuthHelpers };

const CONSENT_TTL = 900; // seconds a login page stays usable
const consentKey = (handle: string) => `chia-consent:${handle}`;

const esc = (s: unknown) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

const SECURITY_HEADERS: Record<string, string> = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  "x-frame-options": "DENY",
  "content-security-policy": "frame-ancestors 'none'",
  // Google Identity Services checks the page origin via the Referer; `no-referrer`
  // makes it reject the button with "origin is not allowed for the given client ID".
  "referrer-policy": "strict-origin-when-cross-origin",
};

function page(title: string, body: string, status = 200, extra?: Headers): Response {
  const headers = new Headers(extra);
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) headers.set(k, v);
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title><style>
:root{color-scheme:light dark;--bg:#f6f7f9;--card:#fff;--fg:#1d2129;--muted:#667085;--line:#d0d5dd;--accent:#16a34a;--err:#b42318}
@media (prefers-color-scheme:dark){:root{--bg:#0f1115;--card:#181b21;--fg:#e6e8eb;--muted:#98a2b3;--line:#344054;--err:#f97066}}
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--bg);color:var(--fg);font:15px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;padding:16px}
.card{width:100%;max-width:400px;background:var(--card);border:1px solid var(--line);border-radius:14px;padding:28px}
h1{font-size:20px;margin:0 0 6px}p{margin:0 0 16px;color:var(--muted)}b{color:var(--fg)}
label{display:block;font-size:13px;margin:12px 0 4px}input{width:100%;padding:10px 12px;border:1px solid var(--line);border-radius:8px;background:transparent;color:inherit;font:inherit}
button{width:100%;padding:10px 12px;border-radius:8px;border:0;font:inherit;font-weight:600;cursor:pointer;margin-top:16px}
.primary{background:var(--accent);color:#fff}.ghost{background:transparent;color:var(--muted);border:1px solid var(--line);margin-top:10px}
.err{color:var(--err);background:color-mix(in srgb,var(--err) 10%,transparent);padding:8px 12px;border-radius:8px;margin-bottom:12px}
.sep{display:flex;align-items:center;gap:8px;color:var(--muted);font-size:12px;margin:18px 0 6px}.sep:before,.sep:after{content:"";flex:1;border-top:1px solid var(--line)}
#gbtn{display:flex;justify-content:center;min-height:44px}
</style></head><body><main class="card">${body}</main></body></html>`;
  return new Response(html, { status, headers });
}

function loginPage(details: ConsentDescription, handle: string, googleId: string | null, error = "", status = 200, headers?: Headers) {
  const client = details.clientDomain ? `${details.clientName} (${details.clientDomain})` : details.clientName;
  const google = googleId
    ? `<div class="sep">or</div><div id="gbtn"></div>
<script src="https://accounts.google.com/gsi/client" async onload="initG()"></script>
<script>function initG(){google.accounts.id.initialize({client_id:${JSON.stringify(googleId)},callback:function(r){var f=document.getElementById('gform');f.credential.value=r.credential;f.submit();}});
google.accounts.id.renderButton(document.getElementById('gbtn'),{theme:'outline',size:'large',text:'continue_with',width:340});}</script>
<form id="gform" method="post" action="/authorize"><input type="hidden" name="handle" value="${esc(handle)}"><input type="hidden" name="credential"><input type="hidden" name="decision" value="google"></form>`
    : "";
  return page(
    "Connect to Chia",
    `<h1>Connect to Chia</h1>
<p><b>${esc(client)}</b> wants to manage your Chia groups, expenses and funds on your behalf. Access is sent to <b>${esc(details.redirectHost)}</b>.</p>
${error ? `<div class="err">${esc(error)}</div>` : ""}
<form method="post" action="/authorize">
<input type="hidden" name="handle" value="${esc(handle)}">
<label for="email">Email</label><input id="email" name="email" type="email" autocomplete="username" required autofocus>
<label for="password">Password</label><input id="password" name="password" type="password" autocomplete="current-password" required>
<button class="primary" name="decision" value="password">Sign in and allow</button>
</form>
${google}
<form method="post" action="/authorize"><input type="hidden" name="handle" value="${esc(handle)}"><button class="ghost" name="decision" value="deny">Deny</button></form>`,
    status,
    headers,
  );
}

const errorPage = (msg: string, status = 400) => page("Chia authorization", `<h1>Authorization failed</h1><p>${esc(msg)}</p>`, status);

export async function handleAuthorize(request: Request, env: AuthEnv): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER;

  if (request.method === "GET") {
    let consent, details;
    try {
      const authRequest = await oauth.parseAuthRequest(request);
      details = await oauth.describeConsent(authRequest);
      consent = await oauth.beginConsent(authRequest);
    } catch (e) {
      return errorPage(e instanceof Error ? e.message : "Invalid authorization request.");
    }
    await env.OAUTH_KV.put(consentKey(consent.handle), JSON.stringify(details), { expirationTtl: CONSENT_TTL });
    return loginPage(details, consent.handle, await googleClientId(env), "", 200, consent.headers);
  }

  if (request.method !== "POST") return errorPage("Method not allowed.", 405);

  const form = await request.formData();
  const handle = String(form.get("handle") ?? "");
  const decision = String(form.get("decision") ?? "");
  const stored = handle ? await env.OAUTH_KV.get(consentKey(handle)) : null;
  if (!stored) return errorPage("This sign-in page has expired. Start the connection again from your MCP client.");
  const details = JSON.parse(stored) as ConsentDescription;

  if (decision === "deny") {
    await env.OAUTH_KV.delete(consentKey(handle));
    try {
      const denied = await oauth.denyConsent(request, handle);
      return new Response(null, { status: 302, headers: denied.headers });
    } catch (e) {
      return errorPage(e instanceof Error ? e.message : "Could not cancel the request.");
    }
  }

  // Verify the Chia credentials before consuming the single-use consent handle,
  // so a typo re-renders the same page instead of forcing a restart.
  const ip = request.headers.get("cf-connecting-ip");
  let tokens: ChiaTokens;
  try {
    if (decision === "google") {
      const credential = String(form.get("credential") ?? "");
      if (!credential) throw new ChiaApiError(400, "Google sign-in did not return a credential.");
      tokens = await loginWithGoogle(env, credential, ip);
    } else {
      tokens = await loginWithPassword(env, String(form.get("email") ?? "").trim(), String(form.get("password") ?? ""), ip);
    }
  } catch (e) {
    // Wrong passwords and rate limits are normal; anything else is a broken sign-in.
    if (!(e instanceof ChiaApiError)) Sentry.captureException(e, { tags: { area: "sign_in" } });
    else if (e.status >= 500) Sentry.captureException(new Error(`Sign-in failed: Chia API ${e.status}`), { tags: { area: "sign_in" } });
    const msg =
      e instanceof ChiaApiError
        ? e.status === 401
          ? "Incorrect email or password."
          : e.status === 429
            ? "Too many attempts. Wait a minute and try again."
            : e.detail
        : "Sign-in failed. Try again.";
    return loginPage(details, handle, await googleClientId(env), msg, 400);
  }

  const user = await currentUser(env, tokens.access_token);
  let approved;
  try {
    approved = await oauth.approveConsent(request, handle);
  } catch (e) {
    return errorPage(e instanceof Error ? e.message : "This sign-in page has expired.");
  }
  await env.OAUTH_KV.delete(consentKey(handle));
  const props: Props = { userId: user.id, email: user.email, chiaToken: tokens.access_token, chiaRefreshToken: tokens.refresh_token };
  const { redirectTo } = await oauth.completeAuthorization({
    request: approved.request,
    userId: user.id,
    metadata: { email: user.email ?? null, label: user.display_name ?? user.email ?? user.id },
    scope: approved.request.scope,
    props,
  });
  approved.headers.set("location", redirectTo);
  return new Response(null, { status: 302, headers: approved.headers });
}

export function homePage(): Response {
  return page(
    "Chia MCP",
    `<h1>Chia MCP server</h1><p>Add <b>https://mcp.chia.dongtran.asia/mcp</b> as a remote MCP server (custom connector) in Claude or any MCP client. You will be asked to sign in with your Chia account.</p>`,
  );
}
