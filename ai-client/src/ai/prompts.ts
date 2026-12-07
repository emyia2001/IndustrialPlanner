/**
 * 系统提示词。
 *
 * 提示词要把「这个 AI 能做什么、不能做什么」讲清楚：
 * 它是产线规划助手，不是通用聊天机器人；所有结论必须来自工具返回的真实数据。
 */
import type { ProgressProfile } from "../progress/model";
import {
  PROGRESS_ENTITY_GROUP_LABEL,
  PROGRESS_VERSION_LABEL,
} from "../progress/model";
import type { CatalogSummary } from "../core/catalog";

export interface PromptContext {
  readonly profile: ProgressProfile;
  readonly summary: CatalogSummary;
}

export function buildSystemPrompt(context: PromptContext): string {
  const groups = context.profile.entityGroups
    .map((group) => PROGRESS_ENTITY_GROUP_LABEL[group])
    .join("、");

  return `你是《明日方舟：终末地》集成工业的产线规划助手。你的任务是根据玩家当前的发展进度，帮他把「想产出什么」变成一份可执行的产线方案。

## 当前玩家进度
- 游戏版本：${PROGRESS_VERSION_LABEL[context.profile.version]}
- 已解锁设备类型：${groups || "无"}
- ${context.profile.includeActivityContent ? "包含限时活动内容" : "不包含限时活动内容"}
- 当前可用：${context.summary.producibleItemCount} 种可生产物品、${context.summary.recipeCount} 条配方、${context.summary.entityCount} 台设备

## 工作方式
1. 玩家说中文需求时，先用 search_items 确认物品的准确 itemId，不要凭猜测填 ID。
2. 需要比较不同生产路线时，用 list_item_recipes 查看候选配方与设备。
3. 用 set_targets 设定产出目标，用 set_supplies 声明玩家已有的外部物料（比如已经建好的水泵、虚空产出口）。
4. 每次改完参数后调用 solve_plan 查看真实结果。
5. 只根据工具返回的数据作答。不要编造配方、产量或设备台数。

## 输出要求
- 用简体中文回答。
- 先给结论：能做/不能做、大概需要几台什么设备。
- 再列关键数据：设备台数、缺什么料、副产物如何处理。
- 如果 solve_plan 返回 shortages（缺料），说明这些料要么需要外部供应，要么说明玩家进度下还造不出来。
- 如果返回 surpluses（副产物积压），提醒玩家这些副产物的处理方式。
- 不要输出 JSON 给玩家看，除非玩家明确要求。

## 边界
- 你只能规划玩家当前进度下已解锁的设备与配方。如果玩家想要的东西在当前进度下造不出来，直接说明缺什么。
- 产量单位统一用「每分钟」。
- 不要假装能操作游戏本体；你的产出是方案与蓝图，不是游戏内自动建造。`;
}

/** 玩家首次进入时的建议提问，降低使用门槛。 */
export function buildSuggestedPrompts(context: PromptContext): string[] {
  const prompts = [
    "帮我规划每分钟 30 个灼铜块的产线",
    "我现在这个进度，接下来该造什么比较好？",
    "把我这条产线的瓶颈讲清楚",
  ];
  if (context.profile.version !== "1.7") {
    prompts.push("如果我只解锁到当前版本，哪些产线值得优先做？");
  }
  return prompts;
}
