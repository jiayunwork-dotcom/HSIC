import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { sentryVitePlugin } from "@sentry/vite-plugin";
import { publishGuardPlugin } from "./scripts/publish.mjs";

// envDir: .env.local stays at the repo root. base "./" lets the built app run from any folder or static host.
// __SUPABASE__ switches the Supabase backend on; the artifact build sets it to false.
//
// Source maps exist only for the Sentry upload build (SENTRY_AUTH_TOKEN set, e.g. CI / Vercel):
// they are emitted "hidden" (no sourceMappingURL comment in the public bundles), the Sentry plugin
// uploads them and deletes the .map files afterwards. The ordinary static build emits NO maps at
// all, so apps/app/dist is safe to publish as-is (the publish-guard plugin is a final backstop).
const sentryUploadConfigured = Boolean(process.env.SENTRY_AUTH_TOKEN);

const sentry = sentryUploadConfigured
  ? [
      sentryVitePlugin({
        org: process.env.SENTRY_ORG ?? "molted",
        project: process.env.SENTRY_PROJECT ?? "molted-app",
        authToken: process.env.SENTRY_AUTH_TOKEN,
        // Self-hosted / mock Sentry endpoints honor SENTRY_URL; unset keeps the plugin default.
        url: process.env.SENTRY_URL,
        // Build-plugin telemetry is unrelated to the source-map upload and would only add network
        // noise (and latency) to offline/CI builds.
        telemetry: false,
        sourcemaps: { filesToDeleteAfterUpload: "./dist/**/*.map" },
      }),
    ]
  : [];

export default defineConfig({
  base: "./",
  envDir: "../..",
  plugins: [react(), ...sentry, publishGuardPlugin()],
  define: { __SUPABASE__: "true" },
  build: {
    // Hidden maps for the Sentry build only; the shipping build has no maps whatsoever.
    sourcemap: sentryUploadConfigured ? "hidden" : false,
    // The publish directory is a merged publication: the site build replaces assets/, while the
    // standalone momentum.html / momentum.local.html exports at the dist root must be preserved.
    // Stale hashed chunks are removed by publishGuardPlugin.buildStart instead of wiping dist.
    emptyOutDir: false,
  },
});
