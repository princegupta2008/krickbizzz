import devServer from "@hono/vite-dev-server";
import path from "path";
import type { Server as HttpServer } from "node:http";
const __dirname = import.meta.dirname;
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";
import { inspectAttr } from "kimi-plugin-inspect-react";
import { attachWebSocketServer } from "./api/realtime/hub";
import { ensureInitialized } from "./api/engine/matchService";

function krikbuzzRealtime(): Plugin {
  return {
    name: "krikbuzz-live-realtime",
    configureServer(server) {
      if (server.httpServer) {
        attachWebSocketServer(server.httpServer as unknown as HttpServer);
      }
      ensureInitialized().catch((err) => {
        console.error("[krikbuzz] simulator init error", err);
      });
    },
  };
}

// https://vite.dev/config/
export default defineConfig({
  plugins: [
    {
      name: "kimi-preview-host",
      config(config) {
        const hosts = config.server?.allowedHosts;
        if (hosts === true || hosts?.includes("3000.proxy.internal")) return;
        return { server: { allowedHosts: ["3000.proxy.internal"] } };
      },
    },
    krikbuzzRealtime(),
    devServer({ entry: "api/boot.ts", exclude: [/^\/(?!api\/).*$/] }),
    inspectAttr(),
    react(),
  ],
  server: {
    port: 3000,
  },
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
      "@contracts": path.resolve(__dirname, "./contracts"),
      "@db": path.resolve(__dirname, "./db"),
      "db": path.resolve(__dirname, "./db"),
    },
  },
  envDir: path.resolve(__dirname),
  build: {
    outDir: path.resolve(__dirname, "dist/public"),
    emptyOutDir: true,
  },
});
