/**
 * 搜索种子注册表（方向 3）。
 *
 * 上游支持用 `--seed search-seed.json` 续搜，成功后也会把种子写到产物目录，
 * 但没有任何机制把它复用起来。同一个目标第二次规划仍然从零开始。
 *
 * 这里按「目标 + 配方选择」建索引，成功后登记、下次自动带上。
 * 种子由上游校验 requestKey，不匹配时自动退回冷启动，不会给出错误结果。
 */
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

export interface SeedIndexEntry {
  readonly signature: string;
  /** 种子文件相对 `.temp/ai-client/seeds` 的路径。 */
  readonly file: string;
  readonly area: number;
  readonly savedAt: number;
  readonly summary: string;
}

interface SeedIndex {
  version: 1;
  entries: Record<string, SeedIndexEntry>;
}

const SEED_ROOT = resolve(".temp/ai-client/seeds");
const INDEX_PATH = resolve(SEED_ROOT, "index.json");

/**
 * 生成稳定签名。
 *
 * 只包含会影响搜索结果的输入；顺序无关的字段先排序，
 * 避免同一目标因数组顺序不同而无法命中。
 */
export function seedSignature(input: {
  readonly targets: readonly { readonly itemId: string; readonly perMinute: number }[];
  readonly recipeChoices?: Readonly<Record<string, string>>;
  readonly sourceBaseId?: string;
}): string {
  const targets = [...input.targets]
    .map((target) => `${target.itemId}@${round(target.perMinute)}`)
    .sort()
    .join(",");
  const choices = Object.entries(input.recipeChoices ?? {})
    .map(([itemId, candidateId]) => `${itemId}=${candidateId}`)
    .sort()
    .join(",");
  const raw = `${targets}|${choices}|${input.sourceBaseId ?? ""}`;
  return createHash("sha256").update(raw).digest("hex").slice(0, 32);
}

async function readIndex(): Promise<SeedIndex> {
  try {
    const parsed: unknown = JSON.parse(await readFile(INDEX_PATH, "utf8"));
    if (parsed !== null && typeof parsed === "object" && (parsed as SeedIndex).version === 1) {
      return parsed as SeedIndex;
    }
  } catch {
    // 索引缺失或损坏都按空索引处理，不影响主流程。
  }
  return { version: 1, entries: {} };
}

/** 登记一个成功产出的种子；同签名覆盖旧记录（新种子面积更小才有意义）。 */
export async function rememberSeed(input: {
  readonly signature: string;
  readonly artifactPath: string;
  readonly area: number;
  readonly summary: string;
}): Promise<void> {
  await mkdir(SEED_ROOT, { recursive: true });
  const source = resolve(input.artifactPath, "search-seed.json");
  let seedText: string;
  try {
    seedText = await readFile(source, "utf8");
  } catch {
    // 上游未写出种子（例如命中缓存）时静默跳过。
    return;
  }

  const file = `${input.signature}.json`;
  await writeFile(resolve(SEED_ROOT, file), seedText, "utf8");

  const index = await readIndex();
  const previous = index.entries[input.signature];
  // 只有面积更小才覆盖，避免用更差的成果替换已有最优。
  if (previous !== undefined && previous.area <= input.area) return;
  index.entries[input.signature] = {
    signature: input.signature,
    file,
    area: input.area,
    savedAt: Date.now(),
    summary: input.summary,
  };
  await writeFile(INDEX_PATH, JSON.stringify(index, null, 2), "utf8");
}

/** 读取可用种子；没有就返回 null，调用方退回冷启动。 */
export async function loadSeed(signature: string): Promise<{ seed: unknown; entry: SeedIndexEntry } | null> {
  const index = await readIndex();
  const entry = index.entries[signature];
  if (entry === undefined) return null;
  try {
    return { seed: JSON.parse(await readFile(resolve(SEED_ROOT, entry.file), "utf8")), entry };
  } catch {
    return null;
  }
}

/** 供界面展示：已沉淀的种子数量与平均面积。 */
export async function seedStats(): Promise<{ count: number; averageArea: number }> {
  const index = await readIndex();
  const entries = Object.values(index.entries);
  if (entries.length === 0) return { count: 0, averageArea: 0 };
  const average = entries.reduce((sum, entry) => sum + entry.area, 0) / entries.length;
  return { count: entries.length, averageArea: Math.round(average) };
}

function round(value: number): number {
  return Math.round(value * 1000) / 1000;
}
