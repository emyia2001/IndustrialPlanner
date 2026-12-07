import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";

const clientRoot = fileURLToPath(new URL(".", import.meta.url));

export default defineConfig({
  root: clientRoot,
  resolve: {
    alias: {
      // 复用上游源码；ai-client 自身代码用相对路径引用，避免与 @ 冲突。
      "@": fileURLToPath(new URL("../src", import.meta.url)),
    },
  },
  test: {
    include: ["test/**/*.test.ts"],
    // 注册表构建较重，单文件串行更稳定。
    fileParallelism: false,
    testTimeout: 120_000,
  },
});
