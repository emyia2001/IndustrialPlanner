/**
 * 为 ai-client 补上 Vite 注入的 import.meta 字段声明。
 *
 * 上游 public-asset-url.ts 使用了 import.meta.glob / import.meta.env；
 * 这些是 Vite 编译期注入的，Node 直跑 tsx 时需要最小声明才能通过类型检查。
 * 规划计算路径不会真正调用它们，只在拼接图标 URL 时才会用到。
 */
interface ImportMetaEnv {
  readonly BASE_URL: string;
  readonly [key: string]: string | undefined;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
  glob: (
    pattern: string | readonly string[],
    options?: Record<string, unknown>,
  ) => Record<string, unknown>;
}
