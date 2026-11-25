import { useEffect, useState } from "react";
import { RefreshCw } from "lucide-react";
import { useTranslation } from "react-i18next";
import { App as CapacitorApp } from "@capacitor/app";
import { isNative } from "@/native";
import {
  parseRelease,
  snoozeUntilTomorrow,
  updateFor,
  type AndroidRelease,
  type UpdateKind,
} from "@/utils/appUpdate";

const SNOOZE_KEY = "app_update_snooze";
const CHECK_INTERVAL_MS = 30 * 60 * 1000;

/** Uploads are served from the API's origin, next to /api/v1. */
function releaseUrl(): string {
  const api = import.meta.env.VITE_API_URL || "/api/v1";
  return new URL("/uploads/android-release.json", new URL(api, window.location.origin)).href;
}

/**
 * The APK is shared through Firebase, not Google Play, so nothing updates it.
 * Tells people inside the app when a newer one is out. Renders nothing on the web.
 */
export default function UpdatePrompt() {
  const { t } = useTranslation("common");
  const [update, setUpdate] = useState<{ release: AndroidRelease; kind: UpdateKind } | null>(null);

  useEffect(() => {
    if (!isNative) return;
    let active = true;
    let lastCheck = 0;

    async function check() {
      const now = Date.now();
      if (Math.abs(now - lastCheck) < CHECK_INTERVAL_MS) return;
      lastCheck = now;
      try {
        // Plain fetch: a failed check must not sign anyone out or reach Sentry.
        const [info, response] = await Promise.all([
          CapacitorApp.getInfo(),
          fetch(`${releaseUrl()}?t=${now}`),
        ]);
        const release = response.ok ? parseRelease(await response.text()) : null;
        if (!active || !release) return;
        const kind = updateFor(release, Number(info.build), localStorage.getItem(SNOOZE_KEY), now);
        setUpdate(kind && { release, kind });
      } catch {
        lastCheck = 0; // Offline or flaky network: try again on the next resume.
      }
    }

    void check();
    const listener = CapacitorApp.addListener("appStateChange", ({ isActive }) => {
      if (isActive) void check();
    });
    return () => {
      active = false;
      void listener.then((handle) => handle.remove());
    };
  }, []);

  if (!update) return null;
  const { release, kind } = update;
  const required = kind === "required";

  function later() {
    localStorage.setItem(SNOOZE_KEY, snoozeUntilTomorrow(release, Date.now()));
    setUpdate(null);
  }

  return (
    <>
      {required && <div className="fixed inset-0 z-[70] bg-black/50" aria-hidden="true" />}
      <div
        role={required ? "alertdialog" : "status"}
        aria-modal={required || undefined}
        aria-labelledby="app-update-title"
        // Above the mobile bottom nav (≈64px) on small screens
        className={`fixed left-4 right-4 bottom-20 md:bottom-6 md:left-auto md:right-6 md:w-96 bg-surface-container-lowest text-on-surface rounded-xl shadow-editorial-xl border border-outline-variant/15 p-4 animate-in slide-in-from-bottom ${required ? "z-[71]" : "z-40"}`}
      >
        <div className="flex items-start gap-3">
          <RefreshCw size={20} className="text-primary flex-shrink-0 mt-0.5" />
          <div className="flex-1 min-w-0">
            <p id="app-update-title" className="text-sm font-semibold">
              {t("app_update.title", { version: release.versionName })}
            </p>
            {required && <p className="text-xs text-on-surface-variant mt-0.5">{t("app_update.required")}</p>}
            {release.notes && (
              <p className="text-xs text-on-surface-variant mt-1 whitespace-pre-line break-words max-h-32 overflow-y-auto">
                {release.notes}
              </p>
            )}
          </div>
        </div>
        <div className="flex justify-end gap-2 mt-3">
          {!required && (
            <button
              type="button"
              onClick={later}
              className="text-sm font-medium px-4 py-2 rounded-lg text-on-surface-variant hover:bg-surface-container transition-colors"
            >
              {t("app_update.later")}
            </button>
          )}
          <button
            type="button"
            onClick={() => window.open(release.url, "_blank")}
            className="bg-primary hover:bg-primary-dim text-on-primary text-sm font-medium px-4 py-2 rounded-lg transition-colors"
          >
            {t("app_update.update")}
          </button>
        </div>
      </div>
    </>
  );
}
