import bifrost from "../../index.ts";
import { log } from "../../ui/notice.ts";

export default function noticeFixture(pi) {
  bifrost(pi);
  pi.registerCommand("fixture-notice", {
    description: "Show a controlled expandable Bifrost notice",
    handler: async (_args, ctx) => {
      log(ctx, "Notice expansion fixture", "Main message stays visible.", "info",
        ["Collapsed fixture summary"], ["Expanded fixture detail"]);
    },
  });
}
