import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import fs from "node:fs";
import path from "node:path";

// When running under Vitest, force a non-production NODE_ENV so that React 19
// loads its development builds. In production builds React omits `React.act`,
// which makes @testing-library/react fall back to the removed
// `react-dom/test-utils` and throw "React.act is not a function".
// This matters on machines where NODE_ENV=production is set globally.
if (process.env.VITEST && process.env.NODE_ENV === "production") {
  process.env.NODE_ENV = "test";
}

function rootDataPlugin(): Plugin {
  const dataDir = path.resolve(__dirname, "../data");
  const distDataDir = path.resolve(__dirname, "dist/data");

  const serveMiddleware = (
    req: { url?: string },
    res: {
      statusCode: number;
      setHeader: (name: string, value: string) => void;
      end: (chunk?: string | Buffer) => void;
    },
    next: () => void
  ) => {
    const reqPath = (req.url || "").split("?")[0];
    if (!reqPath.startsWith("/data/")) {
      return next();
    }
    const filename = path.basename(reqPath);
    if (!filename.endsWith(".json")) {
      return next();
    }
    const fullPath = path.join(dataDir, filename);
    if (!fs.existsSync(fullPath)) {
      res.statusCode = 404;
      res.end("Not Found");
      return;
    }
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    fs.createReadStream(fullPath).pipe(res as unknown as NodeJS.WritableStream);
  };

  return {
    name: "lokum-root-data",
    configureServer(server) {
      server.middlewares.use(serveMiddleware);
    },
    configurePreviewServer(server) {
      server.middlewares.use(serveMiddleware);
    },
    closeBundle() {
      if (fs.existsSync(dataDir)) {
        fs.mkdirSync(distDataDir, { recursive: true });
        fs.cpSync(dataDir, distDataDir, { recursive: true });
      }
    },
  };
}

export default defineConfig(({ mode }) => ({
  base: "/",
  plugins: [react(), tailwindcss(), rootDataPlugin()],
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
  esbuild: {
    pure:
        mode === "production"
            ? ["console.log", "console.info", "console.debug", "console.trace"]
            : [],
  },
  server: {
    allowedHosts: ["localhost-vite.mobulum.xyz", "yotuna.mobulum.com", "yotuna.github.io"],
  },
  test: {
    globals: true,
    environment: "jsdom",
    setupFiles: ["./src/test/setup.ts"],
    css: false,
    include: ["src/**/*.test.{ts,tsx}"],
  },
}));
