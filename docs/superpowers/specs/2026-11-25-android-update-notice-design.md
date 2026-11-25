# Android update notice — design

**Why.** Chia for Android is shared with friends (and their friends) through
Firebase App Distribution, not Google Play, so nothing updates it for them.
People should learn inside the app that a newer APK exists.

**Goals.** A dismissible notice on Android, EN/VI, one tap to the download page;
publishing stays one command (`scripts/distribute-android.sh`).
**Non-goals.** Installing the APK from inside the app; live code updates; the web app.
**Anti-goals.** Never announce a version that is not downloadable. Never block or
break the app because the check failed.

**Approaches.** (1) *Chosen:* own version file + link to the Firebase invite page.
(2) Firebase in-app SDK: beta, testers must sign in with Google to get alerts.
(3) Live updates: a bad update could break the app for everyone.

**Design.**
- `android-release.json` in the R2 bucket `chia-production-uploads`, already served
  publicly by the `chia` Worker at `/uploads/android-release.json`. No backend change
  (the approved sketch had an API endpoint; the existing route does the same job).
  The route sends `max-age=86400`, so the app adds `?t=<now>`.
  Fields: `versionCode`, `versionName`, `minVersionCode`, `notes`, `url`.
- `distribute-android.sh`: refuse if `versionCode` was not raised → build → Firebase
  upload → write the file. `--required` sets `minVersionCode` to this version; otherwise
  the previous value is kept, so skipping a required release does not make it optional.
- App: checks on launch and on resume (at most every 30 minutes). Newer → card with
  Later/Update. Below `minVersionCode` → no Later. Later hides that version for 24 h.
  Any failure, bad file or non-HTTPS link → nothing shown, nothing sent to Sentry.

# Plan

1. `frontend/src/utils/appUpdate.ts` — `parseRelease`, `updateFor(release, build, snooze, now)`;
   tests in `frontend/tests/appUpdate.test.ts` (`npm test`, Node's built-in runner).
2. `frontend/src/components/UpdatePrompt.tsx` (unused until now) rewritten, mounted in `App.tsx`.
3. `scripts/android-release.mjs` (`check`, `publish`) + tests; wire into `distribute-android.sh`.
4. Docs, version 1.4.0 (7), build, verify on an emulator or with a simulated native shell.

**Review focus.** Malformed/missing file; future-proof against `minVersionCode > versionCode`;
snooze must not carry over to a newer version; forgetting to raise `versionCode`;
Firebase upload failing must not publish.
