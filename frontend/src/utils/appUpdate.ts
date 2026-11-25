/**
 * Decides whether the Android app should mention a newer APK.
 * Pure logic (no imports) so `npm test` can run it directly in Node.
 * The file it reads is written by scripts/android-release.mjs.
 */
export interface AndroidRelease {
  versionCode: number;
  versionName: string;
  /** Installs older than this must update. */
  minVersionCode: number;
  notes: string;
  url: string;
}

export type UpdateKind = "optional" | "required";

const DAY_MS = 24 * 60 * 60 * 1000;

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** Returns null for anything unusable: no notice is better than a broken one. */
export function parseRelease(input: unknown): AndroidRelease | null {
  const data = typeof input === "string" ? parseJson(input) : input;
  if (typeof data !== "object" || data === null) return null;
  const { versionCode, versionName, minVersionCode, notes, url } = data as Record<string, unknown>;
  if (!Number.isInteger(versionCode)) return null;
  if (typeof versionName !== "string" || !versionName) return null;
  if (typeof url !== "string" || !url.startsWith("https://")) return null;
  return {
    versionCode: versionCode as number,
    versionName,
    minVersionCode: Number.isInteger(minVersionCode) ? (minVersionCode as number) : 0,
    notes: typeof notes === "string" ? notes : "",
    url,
  };
}

/** The value to store when someone taps "Later". */
export function snoozeUntilTomorrow(release: AndroidRelease, now: number): string {
  return JSON.stringify({ versionCode: release.versionCode, until: now + DAY_MS });
}

function isSnoozed(release: AndroidRelease, stored: string | null, now: number): boolean {
  const snooze = stored ? (parseJson(stored) as { versionCode?: unknown; until?: unknown } | null) : null;
  if (!snooze || snooze.versionCode !== release.versionCode || typeof snooze.until !== "number") return false;
  // More than a day left means the phone's clock moved back.
  return now < snooze.until && snooze.until - now <= DAY_MS;
}

export function updateFor(
  release: AndroidRelease,
  installedBuild: number,
  snooze: string | null,
  now: number,
): UpdateKind | null {
  if (!(installedBuild < release.versionCode)) return null;
  if (installedBuild < release.minVersionCode) return "required";
  return isSnoozed(release, snooze, now) ? null : "optional";
}
