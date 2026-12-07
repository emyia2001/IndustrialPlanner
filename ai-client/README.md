# 终末地集成工业 · AI 规划客户端

基于 [IndustrialPlanner](https://github.com/hsyhhssyy/IndustrialPlanner) 的独立 AI 客户端。

你告诉它「我现在的进度」和「我想产什么」，它给出设备清单、缺料与瓶颈分析，并能一键生成可直接导入规划器的蓝图。

**本目录不改动上游任何 `src/` 代码**，只通过上游公开导出调用其求解器与 EDA 摆位能力。

---

## 它能做什么

| 能力 | 说明 |
| --- | --- |
| 自然语言定目标 | 「帮我规划每分钟 30 个灼铜块」→ 自动解析成规划参数 |
| 按进度推荐内容 | 依据你勾选的已解锁设备与版本，指出哪些产线现在能做、哪些还做不了 |
| 解释结果与瓶颈 | 设备台数、缺料根因、副产物积压、物料循环、总耗电 |
| 自动选配方分支 | 同一物品有多条生产路线时，AI 会对比后选择 |
| 生成可放置蓝图 | 把物料方案交给上游 EDA 求解器，排出真实布局并落盘 |

---

## 快速开始

```bash
# 在仓库根目录先装一次上游依赖（本客户端复用它们）
npm install

# 启动 AI 客户端
npm run --prefix ai-client dev
# 或直接：
npx tsx --tsconfig ai-client/tsconfig.json ai-client/src/server/index.ts
```

打开 http://127.0.0.1:5180

1. 左栏勾选你目前的**发展进度**（版本 + 已解锁设备类型）
2. 中栏展开「AI 连接设置」，填服务地址、模型与 API Key
3. 输入你想产出什么

端口可用环境变量覆盖：`AI_CLIENT_PORT=8080 npx tsx ...`

---

## AI 服务配置

支持任何 **OpenAI 兼容**的 `/chat/completions` 接口，并且需要支持 function calling。

| 服务商 | 服务地址 | 常用模型 |
| --- | --- | --- |
| DeepSeek | `https://api.deepseek.com/v1` | `deepseek-chat` |
| OpenAI | `https://api.openai.com/v1` | `gpt-4o-mini` |
| Moonshot | `https://api.moonshot.cn/v1` | `moonshot-v1-8k` |
| Ollama | `http://127.0.0.1:11434/v1` | `qwen2.5` |

API Key 只保存在浏览器 localStorage，随每次请求转发；服务端不写盘、不记日志。对话历史由浏览器维护，服务端无状态。

---

## 发展进度是怎么建模的

上游没有任何「解锁」概念，因此本客户端自己定义了一套进度档案，数据全部从现有注册表推导，无需人工维护清单：

```ts
interface ProgressProfile {
  version: "1.0" | "1.4" | "1.6" | "1.7";  // 依据配方标签 introduced:*
  entityGroups: string[];                   // 依据实体 uiGroup
  extraRecipeIds: string[];                 // 额外解锁的配方
  excludedRecipeIds: string[];              // 额外排除的配方
  includeActivityContent: boolean;          // 是否包含限时活动内容
}
```

**关键点：未解锁的配方不会进入求解索引。** 过滤后的注册表交给上游 `buildProductionPlanningIndex` 后，求解器根本看不到这些候选，因此 AI 不可能规划出你还没有的设备。如果目标在当前进度下无法生产，会明确告诉你「缺什么、没有配方」，而不是给一个错误方案。

实测效果（目标：灼铜块 30/min）：

| 进度 | 结果 |
| --- | --- |
| 全部解锁 | 30.8 台设备，602.5 kW，副产污水 150/min |
| 关掉「高级制造」 | 无法生产，缺 30/min，标注「无配方」 |
| 关掉「资源与电力」 | 缺料 707/min（抽水泵不可用） |

---

## 工作方式

AI 不直接生成大段 JSON，而是像人一样分步操作规划器。它可以使用这些工具：

| 工具 | 作用 |
| --- | --- |
| `search_items` | 按中文名或 ID 查物品，返回 itemId、是否可生产、默认产量 |
| `list_item_recipes` | 列出某物品的全部生产候选（设备、耗时、输入输出） |
| `set_targets` | 设定产出目标 |
| `set_supplies` | 声明已有外部物料（可标记无限供应） |
| `set_recipe_choice` | 指定某物品用哪条配方 |
| `clear_recipe_choice` | 恢复默认配方 |
| `solve_plan` | 求解，返回设备台数、缺料、副产物 |
| `analyze_bottlenecks` | 对最近一次求解做瓶颈分析 |
| `get_progress_summary` | 查看当前进度与可用内容规模 |

参数用 zod 校验。工具报错不会中断对话，而是作为消息回给模型自行纠正；单轮最多 8 次工具调用，避免死循环。

---

## 目录结构

```
ai-client/
├── src/
│   ├── progress/
│   │   ├── model.ts          # 进度档案类型与默认档位
│   │   └── filter.ts         # 按进度过滤注册表（核心）
│   ├── core/
│   │   ├── catalog.ts        # AI 可读词表：中文名、候选枚举
│   │   ├── solver.ts         # 包装上游求解器 + 瓶颈解释 + 电力汇总
│   │   └── blueprint.ts      # 调用上游 EDA 产出可放置蓝图
│   ├── ai/
│   │   ├── provider.ts       # OpenAI 兼容客户端
│   │   ├── tools.ts          # 9 个 function calling 工具
│   │   ├── prompts.ts        # 系统提示词
│   │   └── orchestrator.ts   # 多轮工具调用循环
│   ├── server/
│   │   ├── routes.ts         # HTTP 路由与静态托管
│   │   └── index.ts          # 入口
│   └── web/                  # 三栏界面（原生 JS，无构建步骤）
└── test/                     # 51 个单元测试
```

---

## HTTP 接口

| 方法 | 路径 | 作用 |
| --- | --- | --- |
| GET | `/api/progress` | 当前进度与可用内容规模 |
| POST | `/api/progress` | 切换进度并返回新的可用规模 |
| POST | `/api/catalog/search` | 检索物品 |
| POST | `/api/catalog/candidates` | 某物品的全部生产候选 |
| POST | `/api/solve` | 求解（不需要 AI Key） |
| POST | `/api/chat` | AI 对话（工具调用编排） |
| POST | `/api/blueprint` | 生成可放置蓝图（EDA 摆位，耗时） |

示例：

```bash
curl -X POST http://127.0.0.1:5180/api/solve \
  -H 'content-type: application/json' \
  -d '{
    "profile": {"version":"1.7","entityGroups":["basicProduction","advancedManufacturing","agriculture","resourcePower","beltLogistics","pipeLogistics","warehouse"]},
    "request": {"targets":[{"itemId":"item_copper_enr2","perMinute":30}]}
  }'
```

---

## 测试

```bash
cd ai-client
npx vitest run --config vitest.config.ts
```

覆盖三块：

- **进度过滤**：版本线解析、分组过滤、阵型一致性、显式解锁与排除的优先级
- **求解包装**：正常求解、产量线性、未知物品拒绝、外部供应生效、进度约束真实生效、耗电汇总
- **工具层**：9 个工具的参数校验与返回值、编排循环的多轮工具调用、历史裁剪
- **蓝图生成**：不可生产目标提前拒绝；产出蓝图通过上游 `normalizeBlueprintDocument` 校验，且实体引用与槽位链接全部有效

---

## 已知限制

- **蓝图生成较慢**：EDA 摆位是组合搜索，小目标约 1 秒，复杂产线可能需要数分钟。默认每次 20 次尝试，可在请求里调整。
- **上游不计算电力**：本客户端按「设备台数 × 单台功率」自行汇总，是估算值，不含供电桩覆盖范围。
- **蓝图产物落在 `.temp/eda/`**：该目录会被上游清理，长期保存需自行导出。
- **蓝图内含虚拟仓库端点**：槽位链接会指向 `entityId: "warehouse"`，这是上游约定的跨基地仓库代理，不在蓝图实体列表内，属正常语义。
- **不支持模块配平**：本客户端固定 `useModules: false`，模块候选不在候选列表里。
- **依赖上游内部导出**：上游 v3 仍在快速演进，接口变动会表现为编译错误。升级上游后请先跑 `npx tsc -p ai-client/tsconfig.json --noEmit`。

---

## 与上游的关系

本目录是**增量**的，不修改上游任何文件：

- 复用 `@/registry` 构建注册表
- 复用 `@/app/shell/production-planning/production-planning-model` 求解
- 复用 `@/scripts/eda/planning-input` 与 `planner-runner` 做蓝图
- 通过 tsconfig `paths` 把 `@/*` 指向 `../src/*`

同步上游时只需 `git merge upstream/v3`，冲突只会出现在本目录之外的可能性很低。

## 许可证

跟随上游 MIT License。
