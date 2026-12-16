import { defineConfig } from "@trigger.dev/sdk";
import { esbuildPlugin } from "@trigger.dev/build/extensions";
import { sentryEsbuildPlugin } from "@sentry/esbuild-plugin";

export default defineConfig({
  project: "proj_jvabspvrxoemofjssgpr",
  dirs: ["./src/trigger"],
  maxDuration: 300,
  build: {
    extensions: process.env.SENTRY_AUTH_TOKEN
      ? [
          esbuildPlugin(
            sentryEsbuildPlugin({
              org: "torciv",
              project: "ai-assistant",
              // Used at deploy time to upload source maps for task stack traces.
              authToken: process.env.SENTRY_AUTH_TOKEN,
            }),
            { placement: "last", target: "deploy" }
          ),
        ]
      : [],
  },
});
