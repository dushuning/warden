import tailwindcss from "@tailwindcss/vite";
import solid from "vite-plugin-solid";
import { defineConfig } from "vitest/config";

// 与 tauri.conf.json 的 devUrl 一致；端口被占时直接报错，免得界面壳连到别的服务上。
const DEV_PORT = 1420;

export default defineConfig({
  plugins: [tailwindcss(), solid()],
  clearScreen: false,
  server: { port: DEV_PORT, strictPort: true, host: "127.0.0.1" },
  build: { target: "es2022", outDir: "dist", emptyOutDir: true },
  test: {
    environment: "jsdom",
    include: ["tests/**/*.test.{ts,tsx}"],
    setupFiles: ["tests/language.setup.ts", "tests/setup.ts"],
    // 组件测试要走 Solid 的浏览器构建，而不是服务端渲染那一份。
    server: { deps: { inline: [/solid-js/, /@solidjs\/testing-library/] } },
  },
  resolve: { conditions: ["development", "browser"] },
});
