import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { sentryVitePlugin } from "@sentry/vite-plugin";
import { execSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import path from "path";

/** SENTRY_AUTH_TOKEN from the environment, or the shared `.env` next to the repo. */
function sentryAuthToken(): string | undefined {
  if (process.env.SENTRY_AUTH_TOKEN) return process.env.SENTRY_AUTH_TOKEN;
  const shared = path.resolve(__dirname, "../../.env");
  return existsSync(shared) ? parseEnv(readFileSync(shared, "utf8")).SENTRY_AUTH_TOKEN : undefined;
}

/** Must match what the native Android SDK reports, so JS and native events share a release. */
function sentryRelease(mode: string): { name: string; dist: string } {
  if (mode === "android") {
    const gradle = readFileSync(path.resolve(__dirname, "android/app/build.gradle"), "utf8");
    const version = /versionName "(.+)"/.exec(gradle)?.[1];
    const code = /versionCode (\d+)/.exec(gradle)?.[1];
    if (!version || !code) throw new Error("versionName/versionCode not found in android/app/build.gradle");
    return { name: `asia.dongtran.chia@${version}+${code}`, dist: code };
  }
  try {
    const sha = execSync("git rev-parse --short HEAD", { cwd: __dirname, encoding: "utf8" }).trim();
    const dirty = execSync("git status --porcelain -- .", { cwd: __dirname, encoding: "utf8" }).trim() ? "-dirty" : "";
    return { name: `chia-web@${sha}${dirty}`, dist: "" };
  } catch {
    return { name: "chia-web@unknown", dist: "" };
  }
}

export default defineConfig(({ command, mode }) => {
  const release = sentryRelease(mode);
  const authToken = command === "build" ? sentryAuthToken() : undefined;

  return {
    plugins: [
      react(),
      tailwindcss(),
      // Uploads source maps, then deletes them so they are never deployed.
      // Without a token the build still works; stack traces are just minified.
      ...(authToken
        ? [
            sentryVitePlugin({
              org: "zuzutran",
              project: "chia-frontend",
              authToken,
              telemetry: false,
              release: { name: release.name, setCommits: false },
              sourcemaps: { filesToDeleteAfterUpload: ["./dist/**/*.map"] },
            }),
          ]
        : []),
    ],
    base: process.env.VITE_BASE_PATH || "/",
    define: {
      __SENTRY_RELEASE__: JSON.stringify(release.name),
      __SENTRY_DIST__: JSON.stringify(release.dist),
    },
    build: { sourcemap: authToken ? "hidden" : false },
    resolve: {
      alias: {
        "@": path.resolve(__dirname, "./src"),
      },
    },
    server: {
      port: 5173,
      proxy: {
        "/api": process.env.VITE_API_PROXY || "http://localhost:8000",
        "/uploads": process.env.VITE_API_PROXY || "http://localhost:8000",
      },
    },
  };
});
