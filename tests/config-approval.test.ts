import assert from "node:assert/strict";
import { it } from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { wrapApprovalLines } from "../config-approval.ts";

it("wraps shared view text by terminal cells without dropping whitespace", () => {
  const source = "  wide 界界 e\u0301 😀 end  ";
  const lines = wrapApprovalLines(source, 9);
  assert.equal(lines.join(""), source);
  assert.ok(lines.every((line) => visibleWidth(line) <= 9));
  assert.deepEqual(wrapApprovalLines("a\n\nb", 9), ["a", "", "b"]);
  assert.throws(() => wrapApprovalLines("x", 0));
});
