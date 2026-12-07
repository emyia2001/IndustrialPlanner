/** 服务入口。 */
import { setLocalPlannerViewer, startServer } from "./routes";

/**
 * 探测本地是否跑着 IndustrialPlanner。
 *
 * embed 允许「双向 loopback HTTP」，所以只要能连上本地规划器，
 * 就优先用它预览蓝图，省去 HTTPS 部署。
 */
async function detectLocalPlanner(): Promise<string | null> {
  const candidates = [
    process.env.PLANNER_VIEWER_BASE?.trim(),
    "http://127.0.0.1:5173/",
    "http://127.0.0.1:5187/",
  ].filter((value): value is string => value !== undefined && value.length > 0);

  for (const candidate of candidates) {
    try {
      const response = await fetch(candidate, { signal: AbortSignal.timeout(1200) });
      if (response.ok) return candidate;
    } catch {
      // 连不上就换下一个；这是正常情况，不记日志噪音。
    }
  }
  return null;
}

const localViewer = await detectLocalPlanner();
if (localViewer !== null) {
  setLocalPlannerViewer(localViewer);
  console.log(`检测到本地 IndustrialPlanner：${localViewer}`);
}

startServer();
