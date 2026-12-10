/**
 * 意图解析：自然语言 → GoalSpec。
 *
 * 只调用一次模型，且只要求它做「文本理解」这件事——把中文需求映射成
 * 物品 ID、产量、优化取向。所有数值与可行性由后续算法校验。
 *
 * 没有 API Key 时退化为本地规则解析：按物品中文名匹配 + 数字提取，
 * 覆盖「每分钟 30 个灼铜块」这类最常见表述，保证整条链路离线可用。
 */
import type { RegistryContract } from "@/domain/registry/registry-contract";
import type { ProductionPlanningIndex } from "@/app/shell/production-planning/production-planning-model";
import { resolveRegistryDisplayName } from "@/shared/i18n";
import { OBJECTIVE_PRESETS, type ObjectivePresetId } from "../core/objectives";
import type { EdaMode } from "../core/eda-orchestrator";
import { chatCompletion, type ProviderConfig } from "./provider";
import type { GoalSpec, GoalSupply, GoalTarget } from "./spec";

export interface InterpretInput {
  readonly text: string;
  readonly registry: RegistryContract;
  readonly index: ProductionPlanningIndex;
  /** 未提供时不调用模型，直接走本地规则解析。 */
  readonly provider?: ProviderConfig | null;
}

/** 解析结果附带诊断，便于界面提示「我是怎么理解你的」。 */
export interface InterpretOutcome {
  readonly spec: GoalSpec;
  /** 模型或规则没有把握时给出的提示。 */
  readonly warnings: readonly string[];
}

const EDA_MODES: readonly EdaMode[] = ["quick", "balanced", "compact"];

export async function interpretGoal(input: InterpretInput): Promise<InterpretOutcome> {
  const text = input.text.trim();
  if (text.length === 0) throw new Error("请描述你想产出什么。");

  const vocabulary = buildVocabulary(input.registry, input.index);
  if (input.provider == null) {
    return interpretByRules(text, vocabulary, input.index);
  }

  try {
    const parsed = await interpretByModel(text, vocabulary, input.provider);
    const normalized = normalizeSpec(parsed, input.index);
    if (normalized.spec.targets.length === 0) {
      throw new Error("模型没有给出有效目标");
    }
    return normalized;
  } catch (error) {
    // 模型不可用或输出不可信时，退回本地规则，避免整次请求失败。
    const fallback = interpretByRules(text, vocabulary, input.index);
    return {
      spec: fallback.spec,
      warnings: [
        `AI 解析失败，已改用本地规则：${error instanceof Error ? error.message : String(error)}`,
        ...fallback.warnings,
      ],
    };
  }
}

interface VocabularyEntry {
  readonly itemId: string;
  readonly name: string;
}

/**
 * 给模型看的物品词表。
 *
 * 只包含可生产物品与一级原料，够覆盖绝大多数需求；
 * 全量 266 个词条约 2–3k tokens，可以接受。
 */
export function buildVocabulary(
  registry: RegistryContract,
  index: ProductionPlanningIndex,
): VocabularyEntry[] {
  const entries: VocabularyEntry[] = [];
  for (const item of registry.itemDefinitions) {
    const producible = (index.candidatesByOutputItem.get(item.id) ?? []).length > 0;
    const raw = index.rawResourceItemIds.has(item.id);
    if (!producible && !raw) continue;
    entries.push({ itemId: item.id, name: resolveRegistryDisplayName(item, "zh-CN") });
  }
  return entries;
}

async function interpretByModel(
  text: string,
  vocabulary: readonly VocabularyEntry[],
  provider: ProviderConfig,
): Promise<unknown> {
  const vocabularyText = vocabulary.map((entry) => `${entry.itemId}=${entry.name}`).join("\n");
  const objectives = Object.values(OBJECTIVE_PRESETS)
    .map((preset) => `${preset.id}=${preset.label}`)
    .join("、");

  const response = await chatCompletion(provider, {
    messages: [
      {
        role: "system",
        content: [
          "你是《明日方舟：终末地》集成工业的规划参数解析器。",
          "只把用户需求翻译成结构化参数，不要自己计算产量、设备数量或方案。",
          "物品必须使用下面词表里的 itemId，不要编造。",
          "产量单位统一为每分钟。",
          `可选优化取向：${objectives}。`,
          "出图取向 edaMode：quick（快速出图）、balanced（平衡）、compact（紧凑省地）。",
          "用户没有明确的字段就不要填。",
          "",
          "物品词表（itemId=中文名）：",
          vocabularyText,
        ].join("\n"),
      },
      {
        role: "user",
        content: [
          `需求：${text}`,
          "",
          "只输出 JSON，不要解释。格式：",
          '{"targets":[{"itemId":"item_xxx","perMinute":30}],',
          '"supplies":[{"itemId":"item_yyy","perMinute":60,"isInfinite":false}],',
          '"objective":"balanced","edaMode":"balanced",',
          '"constraints":{"maxPowerKw":null,"maxDeviceCount":null,"maxFootprint":null},',
          '"notes":"一句话说明你的理解"}',
        ].join("\n"),
      },
    ],
  });

  return parseJsonLoose(response.content ?? "");
}

/** 模型偶尔会包 markdown 代码块或前后缀，这里做宽松提取。 */
function parseJsonLoose(text: string): unknown {
  const trimmed = text.trim();
  if (trimmed.length === 0) throw new Error("模型没有返回内容");
  try {
    return JSON.parse(trimmed);
  } catch {
    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");
    if (start < 0 || end <= start) throw new Error("模型输出不是 JSON");
    return JSON.parse(trimmed.slice(start, end + 1));
  }
}

/** 结构化校验：物品必须存在、产量必须为正、取向必须在枚举内。 */
function normalizeSpec(
  value: unknown,
  index: ProductionPlanningIndex,
): InterpretOutcome {
  if (value === null || typeof value !== "object") throw new Error("解析结果不是对象");
  const input = value as Record<string, unknown>;
  const warnings: string[] = [];

  const targets: GoalTarget[] = [];
  for (const entry of asArray(input.targets)) {
    if (entry === null || typeof entry !== "object") continue;
    const row = entry as Record<string, unknown>;
    const itemId = typeof row.itemId === "string" ? row.itemId : "";
    const perMinute = typeof row.perMinute === "number" ? row.perMinute : Number(row.perMinute);
    if (!index.itemById.has(itemId)) {
      warnings.push(`忽略了未知物品：${itemId}`);
      continue;
    }
    if (!Number.isFinite(perMinute) || perMinute <= 0) {
      warnings.push(`忽略了无效产量：${itemId}`);
      continue;
    }
    targets.push({ itemId, perMinute: round(perMinute) });
  }

  const supplies: GoalSupply[] = [];
  for (const entry of asArray(input.supplies)) {
    if (entry === null || typeof entry !== "object") continue;
    const row = entry as Record<string, unknown>;
    const itemId = typeof row.itemId === "string" ? row.itemId : "";
    const perMinute = typeof row.perMinute === "number" ? row.perMinute : Number(row.perMinute);
    if (!index.itemById.has(itemId)) continue;
    if (!Number.isFinite(perMinute) || perMinute < 0) continue;
    supplies.push({ itemId, perMinute: round(perMinute), isInfinite: row.isInfinite === true });
  }

  const objective = isObjective(input.objective) ? input.objective : "balanced";
  const edaMode = isEdaMode(input.edaMode) ? input.edaMode : "balanced";
  const constraintsInput = input.constraints !== null && typeof input.constraints === "object"
    ? input.constraints as Record<string, unknown>
    : {};
  const constraints = {
    ...(positiveNumber(constraintsInput.maxPowerKw) === undefined
      ? {}
      : { maxPowerKw: positiveNumber(constraintsInput.maxPowerKw)! }),
    ...(positiveNumber(constraintsInput.maxDeviceCount) === undefined
      ? {}
      : { maxDeviceCount: positiveNumber(constraintsInput.maxDeviceCount)! }),
    ...(positiveNumber(constraintsInput.maxFootprint) === undefined
      ? {}
      : { maxFootprint: positiveNumber(constraintsInput.maxFootprint)! }),
  };

  return {
    spec: {
      targets,
      supplies,
      objective,
      edaMode,
      constraints,
      source: "ai",
      notes: typeof input.notes === "string" ? input.notes.slice(0, 200) : "",
    },
    warnings,
  };
}

// ── 本地规则解析（无 Key 兜底） ──

const OBJECTIVE_KEYWORDS: readonly { readonly pattern: RegExp; readonly id: ObjectivePresetId }[] = [
  { pattern: /省电|耗电|功率|电费/, id: "power" },
  { pattern: /省地|占地|紧凑|小一点|空间/, id: "footprint" },
  { pattern: /少设备|台数|机器少/, id: "devices" },
  { pattern: /省原料|原料紧|少用料/, id: "materials" },
];

const EDA_KEYWORDS: readonly { readonly pattern: RegExp; readonly id: EdaMode }[] = [
  { pattern: /快点|快速|赶紧|先看看/, id: "quick" },
  { pattern: /紧凑|省地|尽量小/, id: "compact" },
];

function interpretByRules(
  text: string,
  vocabulary: readonly VocabularyEntry[],
  index: ProductionPlanningIndex,
): InterpretOutcome {
  const warnings: string[] = [];
  const targets: GoalTarget[] = [];
  const seen = new Set<string>();

  // 按常见分隔符切成片段，每个片段里找「物品名 + 数字」。
  const segments = text.split(/[，,、;；和跟与+＋\n]/).map((part) => part.trim()).filter(Boolean);

  // 长名优先，避免「灼铜块」被「灼铜」抢先匹配。
  const sorted = [...vocabulary].sort((left, right) => right.name.length - left.name.length);

  const collect = (segment: string, segmentNumber: number | null) => {
    const matches = sorted.filter((entry) => segment.includes(entry.name));
    if (matches.length === 0) return false;
    // 一个片段里出现多个物品名时，取最长的那个作为该片段的目标。
    const best = matches[0]!;
    const number = segmentNumber ?? extractNumber(segment);
    if (number === null || number <= 0) {
      warnings.push(`「${best.name}」没有识别到产量，已忽略`);
      return true;
    }
    if (seen.has(best.itemId)) return true;
    seen.add(best.itemId);
    targets.push({ itemId: best.itemId, perMinute: round(number) });
    return true;
  };

  if (segments.length === 0) {
    collect(text, extractNumber(text));
  } else {
    for (const segment of segments) {
      if (!collect(segment, null)) {
        // 片段没提到物品但带数字时，归给整体目标的第一个物品（常见于「30/min 的息壤气」）。
        const number = extractNumber(segment);
        if (number !== null) {
          const globalMatch = sorted.find((entry) => text.includes(entry.name));
          if (globalMatch !== undefined && !seen.has(globalMatch.itemId)) {
            seen.add(globalMatch.itemId);
            targets.push({ itemId: globalMatch.itemId, perMinute: round(number) });
          }
        }
      }
    }
  }

  if (targets.length === 0) {
    // 最后再试一次：整段文本里找物品名，数字取全文第一个。
    const globalMatch = sorted.find((entry) => text.includes(entry.name));
    const number = extractNumber(text);
    if (globalMatch !== undefined && number !== null) {
      targets.push({ itemId: globalMatch.itemId, perMinute: round(number) });
    } else {
      throw new Error("没能从这句话里识别出目标物品与产量，请换个说法，例如「每分钟 30 个灼铜块」。");
    }
  }

  const objective = OBJECTIVE_KEYWORDS.find((entry) => entry.pattern.test(text))?.id ?? "balanced";
  const edaMode = EDA_KEYWORDS.find((entry) => entry.pattern.test(text))?.id ?? "balanced";
  const notes = [
    objective === "balanced" ? "" : `按「${OBJECTIVE_PRESETS[objective].label}」理解`,
    edaMode === "balanced" ? "" : edaMode === "quick" ? "优先快速出图" : "优先紧凑布局",
  ].filter(Boolean).join("，");

  // 校验物品在当前进度下确实可生产，给玩家明确提示。
  for (const target of targets) {
    const producible = (index.candidatesByOutputItem.get(target.itemId) ?? []).length > 0;
    if (!producible) warnings.push(`「${index.itemById.get(target.itemId)?.nameKey ?? target.itemId}」在当前进度下没有生产配方`);
  }

  return {
    spec: {
      targets,
      supplies: [],
      objective,
      edaMode,
      constraints: {},
      source: "fallback",
      notes,
    },
    warnings,
  };
}

function extractNumber(text: string): number | null {
  // 支持「30」「30.5」「1.5万」等常见写法。
  const match = /(\d+(?:\.\d+)?)\s*(万)?/.exec(text);
  if (match === null) return null;
  const base = Number(match[1]);
  if (!Number.isFinite(base)) return null;
  return match[2] === "万" ? base * 10_000 : base;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function isObjective(value: unknown): value is ObjectivePresetId {
  return typeof value === "string" && value in OBJECTIVE_PRESETS;
}

function isEdaMode(value: unknown): value is EdaMode {
  return typeof value === "string" && (EDA_MODES as readonly string[]).includes(value);
}

function positiveNumber(value: unknown): number | undefined {
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}
