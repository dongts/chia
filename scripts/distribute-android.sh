#!/usr/bin/env bash
# Build the debug APK, push it to Firebase App Distribution testers, then let
# installed apps know about it (in-app "new version" notice).
#
#   scripts/distribute-android.sh [--required] ["release notes"]
#
# The notes are shown to everyone in the app, so write them for people.
# --required removes "Later" from the notice for every older version.
#
# Needs CLOUDFLARE_API_TOKEN (personal .env) for the in-app notice.
# Requires a one-time `firebase login` (or GOOGLE_APPLICATION_CREDENTIALS /
# FIREBASE_TOKEN in CI) and the Firebase Android app id:
#   CHIA_FIREBASE_APP_ID   e.g. 1:384755803003:android:xxxxxxxxxxxx
#   CHIA_FIREBASE_TESTERS  comma-separated emails (optional; defaults to the
#                          "testers" group in the console)
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PROJECT="${CHIA_FIREBASE_PROJECT:-chia-ab0bf}"
APP_ID="${CHIA_FIREBASE_APP_ID:-1:384755803003:android:d85187e648de278cc6d3de}"

REQUIRED=()
if [[ "${1:-}" == "--required" ]]; then
  REQUIRED=(--required)
  shift
fi
APP_NOTES="${1:-}"
NOTES="${APP_NOTES:-$(git -C "$ROOT" log -1 --pretty='%h %s')}"

# Fail before the slow build: without a higher versionCode nobody is notified.
: "${CLOUDFLARE_API_TOKEN:?Load the personal .env first (needed for the in-app notice)}"
node "$ROOT/scripts/android-release.mjs" check

"$ROOT/scripts/build-android.sh" debug
APK="$ROOT/frontend/android/app/build/outputs/apk/debug/app-debug.apk"

ARGS=(--app "$APP_ID" --project "$PROJECT" --release-notes "$NOTES")
if [[ -n "${CHIA_FIREBASE_TESTERS:-}" ]]; then
  ARGS+=(--testers "$CHIA_FIREBASE_TESTERS")
else
  ARGS+=(--groups testers)
fi

firebase appdistribution:distribute "$APK" "${ARGS[@]}"

# Only reached when the upload worked: never announce an APK nobody can get.
node "$ROOT/scripts/android-release.mjs" publish --notes="$APP_NOTES" "${REQUIRED[@]}"
