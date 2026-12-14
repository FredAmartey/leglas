import { defineConfig, mergeConfig } from "vite";

import base from "./vite.config.ts";

const port = Number(process.env["LEGLAS_PORT"] ?? 5180);

const api = process.env["LEGLAS_API"] ?? "http://localhost:4100";

export default mergeConfig(
  base,
  defineConfig({
    server: {
      host: "127.0.0.1",
      port,
      strictPort: true,
      proxy: {
        "/leglas/api": { changeOrigin: true, target: api, ws: true },
        "^/(?!leglas/|favicon\\.svg$)": { changeOrigin: true, target: api, ws: true },
      },
    },
  }),
);
