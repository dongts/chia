// Tells installed Android apps which APK is the newest (see UpdatePrompt.tsx).
//
//   node scripts/android-release.mjs check
//   node scripts/android-release.mjs publish [--required] [--notes "What changed"]
//
// Run by distribute-android.sh. Needs CLOUDFLARE_API_TOKEN to publish.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const OBJECT = "chia-production-uploads/android-release.json";
const PUBLIC_URL = "https://api.chia.dongtran.asia/uploads/android-release.json";
const INVITE_URL = "https://appdistribution.firebase.dev/i/5e6cb4d910ee0c2e";

export function installedVersion(gradle) {
  const versionCode = Number(/versionCode (\d+)/.exec(gradle)?.[1]);
  const versionName = /versionName "(.+)"/.exec(gradle)?.[1];
  if (!versionCode || !versionName) throw new Error("versionCode/versionName not found in build.gradle");
  return { versionCode, versionName };
}

export function assertNewer(version, previous) {
  if (previous && version.versionCode <= previous.versionCode) {
    throw new Error(
      `versionCode ${version.versionCode} is not above the published ${previous.versionCode} ` +
        `(${previous.versionName}): raise it in frontend/android/app/build.gradle`,
    );
  }
}

export function buildRelease({ version, previous, required = false, notes = "" }) {
  return {
    ...version,
    // Kept across releases: skipping a required one must not make it optional.
    minVersionCode: required ? version.versionCode : (previous?.minVersionCode ?? 0),
    notes: notes.trim(),
    url: process.env.CHIA_ANDROID_DOWNLOAD_URL || INVITE_URL,
  };
}

async function published() {
  const response = await fetch(`${PUBLIC_URL}?t=${Date.now()}`);
  if (response.status === 404) return null; // Nothing published yet.
  if (!response.ok) throw new Error(`Could not read ${PUBLIC_URL}: HTTP ${response.status}`);
  return response.json();
}

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: { required: { type: "boolean" }, notes: { type: "string" } },
  });
  const version = installedVersion(readFileSync(join(ROOT, "frontend/android/app/build.gradle"), "utf8"));
  const previous = await published();
  assertNewer(version, previous);
  if (positionals[0] === "check") return;
  if (positionals[0] !== "publish") throw new Error("usage: android-release.mjs check|publish");

  const release = buildRelease({ version, previous, required: values.required, notes: values.notes });
  const dir = mkdtempSync(join(tmpdir(), "chia-release-"));
  try {
    const file = join(dir, "android-release.json");
    writeFileSync(file, JSON.stringify(release));
    const { status } = spawnSync(
      process.execPath,
      [join(ROOT, "cloudflare/scripts/cf.mjs"), "r2", "object", "put", OBJECT,
        "--file", file, "--content-type", "application/json", "--remote"],
      { stdio: "inherit" },
    );
    if (status !== 0) throw new Error("Cloudflare upload failed; rerun only this step with the same --notes/--required: node scripts/android-release.mjs publish");
  } finally {
    rmSync(dir, { recursive: true });
  }
  const live = await published();
  if (live?.versionCode !== version.versionCode) throw new Error("Uploaded, but the public file does not match yet");
  console.log(`In-app notice: ${version.versionName} (${version.versionCode})${values.required ? ", required" : ""}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}
