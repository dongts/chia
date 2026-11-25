/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_SENTRY_DSN?: string;
}

declare const __SENTRY_RELEASE__: string;
declare const __SENTRY_DIST__: string;
