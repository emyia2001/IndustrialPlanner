/**
 * 规划目标的结构化描述。
 *
 * 这是新旧架构的分界：AI 不再逐步调用工具改参数，而是**一次**把自然语言
 * 解析成这份 GoalSpec，后续全部由确定性算法执行。
 */
import type { ObjectivePresetId } from "../core/objectives";
import type { EdaMode } from "../core/eda-orchestrator";

export interface GoalTarget {
  readonly itemId: string;
  readonly perMinute: number;
}

export interface GoalSupply {
  readonly itemId: string;
  readonly perMinute: number;
  readonly isInfinite: boolean;
}

export interface GoalConstraints {
  readonly maxPowerKw?: number;
  readonly maxDeviceCount?: number;
  readonly maxFootprint?: number;
}

export interface GoalSpec {
  readonly targets: readonly GoalTarget[];
  readonly supplies: readonly GoalSupply[];
  readonly objective: ObjectivePresetId;
  readonly edaMode: EdaMode;
  readonly constraints: GoalConstraints;
  /** 解析来源：AI 解析、本地规则解析、或用户直接给定。 */
  readonly source: "ai" | "fallback" | "explicit";
  /** 给用户看的解析说明，例如「按省电优先理解」。 */
  readonly notes: string;
}

export const EMPTY_SPEC: GoalSpec = {
  targets: [],
  supplies: [],
  objective: "balanced",
  edaMode: "balanced",
  constraints: {},
  source: "explicit",
  notes: "",
};
