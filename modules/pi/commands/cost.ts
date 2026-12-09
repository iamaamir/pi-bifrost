import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getCostReportData } from "../../../cost-report.ts";
import { formatCostText, showCostView } from "../../../ui/cost-view.ts";
import { uiResult } from "./host-ops.ts";

// Pi adapter handler for /bifrost cost: read session usage, prefer the
// interactive cost view, and fall back to headless text. Read-only with
// respect to routing and BifrostState.

export async function handleCost(ctx: ExtensionContext): Promise<void> {
  const entries = ctx.sessionManager.getEntries();
  const data = getCostReportData(ctx.sessionManager.getBranch(), entries);
  if (!(await showCostView(ctx, data))) {
    await uiResult(ctx, "Session usage", formatCostText(data));
  }
}
