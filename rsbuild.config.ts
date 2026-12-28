import { defineConfig } from "@rsbuild/core";
import { pluginReact } from "@rsbuild/plugin-react";
import fs from "node:fs";
import path from "node:path";

const rootDir = path.resolve(__dirname);
const envPath = path.join(rootDir, ".env");

const loadEnvFile = (filePath: string) => {
  if (!fs.existsSync(filePath)) {
    return;
  }
  const contents = fs.readFileSync(filePath, "utf8");
  contents.split(/\r?\n/).forEach((line) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      return;
    }
    const equalsIndex = trimmed.indexOf("=");
    if (equalsIndex <= 0) {
      return;
    }
    const key = trimmed.slice(0, equalsIndex).trim();
    const rawValue = trimmed.slice(equalsIndex + 1).trim();
    const value = rawValue.replace(/^"|"$/g, "").replace(/^'|'$/g, "");
    if (!process.env[key]) {
      process.env[key] = value;
    }
  });
};

loadEnvFile(envPath);
const rsbuildWorkerUrl = process.env.RSBUILD_WORKER_URL;
const viteWorkerUrl = process.env.VITE_WORKER_URL;
const rsbuildCarTelemetryWorkerUrl = process.env.RSBUILD_CAR_TELEMETRY_WORKER_URL;

export default defineConfig({
  plugins: [pluginReact()],
  html: {
    template: "./public/index.html",
  },
  source: {
    entry: {
      index: "./src/index.tsx",
    },
    define: {
      "import.meta.env.RSBUILD_ARCHIVE_URL": JSON.stringify(process.env.RSBUILD_ARCHIVE_URL || "https://f1-archive.wrick17worker.workers.dev"),
      "import.meta.env.RSBUILD_WORKER_URL": rsbuildWorkerUrl
        ? JSON.stringify(rsbuildWorkerUrl)
        : "undefined",
      "import.meta.env.RSBUILD_CAR_TELEMETRY_WORKER_URL": rsbuildCarTelemetryWorkerUrl
        ? JSON.stringify(rsbuildCarTelemetryWorkerUrl)
        : "undefined",
      "import.meta.env.VITE_WORKER_URL": viteWorkerUrl
        ? JSON.stringify(viteWorkerUrl)
        : "undefined",
    },
  },
  resolve: {
    alias: {
      modules: path.join(rootDir, "src/modules"),
      common: path.join(rootDir, "src/common"),
      eureka: path.join(rootDir, "src/eureka"),
      host: path.join(rootDir, "src/host"),
    },
  },
  output: {
    distPath: {
      root: "dist",
    },
  },
  // Lazy chunks reload the page when the 3D code is first fetched in the background.
  dev: { lazyCompilation: false },
  server: {
    ...(process.env.F1_HTTPS_CERT && process.env.F1_HTTPS_KEY
      ? { https: {
          cert: fs.readFileSync(process.env.F1_HTTPS_CERT),
          key: fs.readFileSync(process.env.F1_HTTPS_KEY),
        } }
      : {}),
    strictPort: true,
    port: 3001,
    historyApiFallback: true,
  }
});
