# 终末地集成工业 · AI 规划

在 [IndustrialPlanner](https://github.com/hsyhhssyy/IndustrialPlanner) 之上的一层规划优化客户端。

**不改上游任何 `src/` 代码**，只通过公开导出调用其求解器与 EDA 摆位能力。

---

## 设计思路

上游有两个现成的确定性引擎：

| 引擎 | 职责 | 现状 |
| --- | --- | --- |
| 生产规划求解器 | 目标 → 配方树、设备台数、缺料 | 配方按「wiki 默认 → ID 字母序」固定选，不做成本优化 |
| EDA 布局求解器 | 配方树 → 可放置蓝图 | 模拟退火 + 规则布线 + 真仿真验收，已用 Optuna 调过超参 |

所以这个客户端**不去重写它们**，而是补上它们缺的三样东西：

```
自然语言 ──[AI 解析]──> GoalSpec ──[路线优化器]──> 更省的配方组合
                                              │
                                              ├──[预算编排]──> 按规模决定的搜索参数
                                              ├──[种子复用]──> 同类目标热启动
                                              └──[EDA]──────> 可放置蓝图
                                                     │
                                          [AI/模板解释] ──> 人话结论
```

AI 只做两件事：**把话翻译成参数**、**把结果翻译成人话**。搜索、求解、排布全部由算法完成。

---

## 六个优化方向

### 1. 路线优化器（核心）

**问题**：上游默认配方是固定优先级，不是成本优化。实测 262 个可生产物品里有 **57 个（21.8%）有多条生产路线**，最多 12 条。

**做法**：坐标下降 + 随机扰动重启，用上游 `computeProductionPlan` 评估。目标函数支持功率、台数、占地、副产物、外料五种权重。

**实测收益**（30/min）：

| 目标 | 默认 | 优化后 | 变化 | 耗时 |
| --- | --- | --- | --- | --- |
| 赫铜块（省电） | 552.5 kW / 28.3 台 | 290 kW / 17 台 | **-47.5% 功率** | 29 ms |
| 液化息壤（省电） | 130 kW | 62.5 kW | **-51.9%** | 7 ms |
| 辉铜（省电） | 445 kW | 270 kW | -39.3% | 16 ms |
| 息壤粉（平衡） | 150 kW | 100 kW | -33.3% | 4 ms |

求解器单次 0.04–0.25 ms，所以几百次评估只需几十毫秒。

### 2. EDA 预算编排

**问题**：摆位参数是固定默认值。实测灼铜块 30/min 要枚举 **65 种矩形尺寸**，每种 1.6 万次提案，大量预算花在注定失败的组合上。

**做法**：按设备占地 + 用户取向（快速 / 平衡 / 紧凑）推导起始面积、面积目标、尝试次数、副产物策略、并发数。失败后自动放宽参数重试一次。

**实测**：小产线排布从 67 秒降到 **1 秒**（分块执行 + 达成立即停）。

### 3. 种子复用

**问题**：上游支持 `--seed search-seed.json` 续搜，成功后也会写出种子，但没有任何复用机制。

**做法**：按「目标 + 配方选择」建签名索引，成功后入库，下次同目标自动带上。上游会校验 `requestKey`，不匹配自动退回冷启动。

**注意**：方案名参与 `requestKey` 指纹，所以必须用**稳定名称**。用时间戳会导致种子永远匹配不上——这是实测踩到的坑。

**实测**：赫铜块 30/min 第二次排布 41s → **30s**，`seedReused: true`。

### 4. 解释层

结构化事实（指标对比、改动明细、缺料、副产物、循环、排布结果）→ 模板或模型改写。模型只允许组织语言，不允许新增数字。没有 API Key 时用模板，信息量相同。

### 5. 拆解再组合

按设备面积占比找可独立的大子树（如「赤铜块」「明状赤铜」），给出拆解建议与预计搜索量下降；确认后每个子产线独立优化并出图，分别预览。小产线（面积 <150 格或台数 <6）不建议拆。

### 6. 进度一致性校验

只读检查：目标在当前进度下有没有配方、保存的配方选择是否被版本或分组排除。只提示，不自动改写。

---

## 一个必须知道的取舍

上游 EDA **不支持导出「明晦炉环境转化」产线**。这类路线往往更省电，但一旦选中，排布会直接失败。

因此「要出图」时，路线优化器会排除环境转化候选，并在界面上明确告知差距：

> 为支持出图已排除环境转化路线；若只看规划，整链还能再省 86.2% 功率。

这是上游能力边界，不是本客户端的 bug。

---

## 快速开始

```bash
# 仓库根目录：上游依赖 + 本地规划器（预览用）
npm install
npx vite --port 5187

# 启客户端
npx tsx --tsconfig ai-client/tsconfig.json ai-client/src/server/index.ts
```

打开 http://127.0.0.1:5180

1. 左栏勾选发展进度（未解锁内容不进入规划）
2. 中栏输入目标，例如「每分钟 30 个赫铜块，尽量省电」
3. 右栏看「默认 → 优化」对比；勾选自动排布时会出图

**不填 API Key 也能用**：意图解析走本地规则，解释走模板。

### 本地预览的先决条件

上游 embed 只接受 HTTPS 或「双向 loopback HTTP」。启动时会自动探测本地 IndustrialPlanner（`127.0.0.1:5173` / `5187`），也可用 `PLANNER_VIEWER_BASE` 指定。

---

## AI 配置

任何 OpenAI 兼容、支持 function calling 的服务：

| 服务商 | 地址 | 模型 |
| --- | --- | --- |
| DeepSeek | `https://api.deepseek.com/v1` | `deepseek-chat` |
| OpenAI | `https://api.openai.com/v1` | `gpt-4o-mini` |
| Moonshot | `https://api.moonshot.cn/v1` | `moonshot-v1-8k` |
| Ollama | `http://127.0.0.1:11434/v1` | `qwen2.5` |

Key 只存在浏览器 localStorage，随请求转发；服务端不写盘、不记日志。

---

## HTTP 接口

| 方法 | 路径 | 作用 |
| --- | --- | --- |
| GET | `/api/config` | 目标预设、出图取向、种子统计、查看器地址 |
| GET/POST | `/api/progress` | 读取 / 切换发展进度 |
| POST | `/api/plan` | **一站式**：解析 → 路线优化 → 预算编排 → 解释 |
| POST | `/api/plan/decompose` | 拆解为子产线并分别排队出图 |
| GET | `/api/blueprint/job/:id` | 排布任务状态 |
| POST | `/api/catalog/search` | 物品检索 |
| GET | `/artifacts/:dir/blueprint.json` | 蓝图产物（CORS） |

`/api/plan` 请求：

```json
{
  "profile": { "version": "1.7", "entityGroups": ["basicProduction", "advancedManufacturing"] },
  "text": "每分钟 30 个赫铜块，尽量省电",
  "objective": "power",        // 可省略，跟随文字
  "edaMode": "quick",          // 可省略
  "withBlueprint": true,
  "ai": { "baseUrl": "https://api.deepseek.com/v1", "apiKey": "sk-…", "model": "deepseek-chat" }
}
```

---

## 目录结构

```
ai-client/src/
├── core/
│   ├── objectives.ts          # 指标提取、权重、归一化打分
│   ├── route-optimizer.ts     # 方向 1：坐标下降 + 随机重启
│   ├── eda-orchestrator.ts    # 方向 2：预算编排 + 失败调整
│   ├── seed-registry.ts       # 方向 3：种子索引与复用
│   ├── decompose.ts           # 方向 5：切口分析
│   ├── solver.ts              # 上游求解器包装
│   ├── catalog.ts             # 词表与候选枚举
│   └── blueprint.ts           # EDA 驱动 + 异步队列
├── ai/
│   ├── interpret.ts           # 自然语言 → GoalSpec（含本地规则兜底）
│   ├── explain.ts             # 事实 → 人话（含模板兜底）
│   ├── spec.ts                # GoalSpec 定义
│   └── provider.ts            # OpenAI 兼容客户端
├── progress/
│   ├── model.ts               # 进度档案
│   ├── filter.ts              # 按进度过滤注册表
│   └── validate.ts            # 方向 6：一致性校验
├── server/routes.ts           # 一站式接口
└── web/                       # 三栏界面（原生 JS，无构建）
```

---

## 测试

```bash
cd ai-client
npx vitest run --config vitest.config.ts
```

覆盖：目标函数、路线优化器（含可复现性与硬约束）、预算编排、拆解门槛、进度校验、种子签名、本地规则解析、蓝图生成与上游校验器接受度、异步队列去重。

---

## 已知限制

- **出图损失省电**：环境转化路线无法导出，见上文取舍说明。
- **排布仍是串行**：一次只算一个，避免抢满 CPU；相同签名的任务会复用。
- **种子只在同目标完全一致时命中**：配方选择或目标一变就退回冷启动（上游 `requestKey` 校验）。
- **拆解只做切口建议与独立出图**：多张蓝图需要玩家自行在同一基地拼接。
- **蓝图产物在 `.temp/eda/`**：会被上游清理，长期保存需自行导出。
- **配方名可能显示为组合名**：上游只有 101/358 条配方有中文名 key，其余用「设备名 · 产物名」（与上游界面一致）。

## 与上游的关系

增量目录，不修改上游文件：

- `@/registry` 构建注册表
- `@/app/shell/production-planning/production-planning-model` 求解
- `@/scripts/eda/planning-input` + `planner-runner` 排布
- `@/blueprint-planner/*` 预算与种子类型

上游升级后先跑 `npx tsc -p ai-client/tsconfig.json --noEmit`。

## 许可证

跟随上游 MIT License。
