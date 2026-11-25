// Bundle, give the bundle Sentry debug IDs, upload its source maps, then deploy that exact bundle.
// Tokens: CLOUDFLARE_API_TOKEN (see ../scripts/cf.mjs) and SENTRY_AUTH_TOKEN, from the environment
// or the shared `.env` next to the repo. `--dry-run` stops before uploading or deploying.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";

const cwd = fileURLToPath(new URL("./", import.meta.url));
const shared = fileURLToPath(new URL("../../../.env", import.meta.url));
const env = { ...(existsSync(shared) ? parseEnv(readFileSync(shared, "utf8")) : {}), ...process.env };
const dryRun = process.argv.includes("--dry-run");

function run(cmd, ...args) {
  const r = spawnSync(cmd, args, { cwd, env, stdio: "inherit" });
  if (r.status !== 0) process.exit(r.status ?? 1);
}
const wrangler = (...args) => run(process.execPath, "../scripts/cf.mjs", ...args, "--config", "mcp/wrangler.jsonc");
const sentry = (...args) => run("npx", "sentry-cli", "sourcemaps", ...args);

rmSync(`${cwd}dist`, { recursive: true, force: true });
wrangler("deploy", "--dry-run", "--outdir", `${cwd}dist`);
sentry("inject", "dist");
if (dryRun) process.exit(0);
if (env.SENTRY_AUTH_TOKEN) sentry("upload", "--org", "zuzutran", "--project", "chia-mcp", "dist");
else console.warn("SENTRY_AUTH_TOKEN not set: deploying without readable stack traces");
wrangler("deploy", `${cwd}dist/index.js`, "--no-bundle");
