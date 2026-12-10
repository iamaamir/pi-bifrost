import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  AFFINITY_MODE_NAMES,
  affinityModeIsOff,
  affinityObservationEnabled,
  affinityRetentionEnabled,
  canonicalAffinityMode,
  isAffinityMode,
  resolvePiAffinityMode,
} from "../mode.ts";

describe("affinity mode contract", () => {
  it("names every supported mode exactly once", () => {
    assert.deepEqual([...AFFINITY_MODE_NAMES], ["off", "observe", "sticky", "retain-within-tier"]);
    for (const mode of AFFINITY_MODE_NAMES) assert.equal(isAffinityMode(mode), true);
    for (const invalid of [undefined, null, "", "on", "retain", "RETAIN-WITHIN-TIER", 1, {}]) {
      assert.equal(isAffinityMode(invalid), false);
    }
  });

  it("normalizes the legacy retention spelling to sticky", () => {
    assert.equal(canonicalAffinityMode("retain-within-tier"), "sticky");
    assert.equal(canonicalAffinityMode("sticky"), "sticky");
    assert.equal(canonicalAffinityMode("observe"), "observe");
    assert.equal(canonicalAffinityMode("off"), "off");
  });

  it("owns the behavioral meaning of each mode", () => {
    assert.deepEqual(
      AFFINITY_MODE_NAMES.map((mode) => [mode, affinityObservationEnabled(mode), affinityRetentionEnabled(mode)]),
      [
        ["off", false, false],
        ["observe", true, false],
        ["sticky", true, true],
        ["retain-within-tier", true, true],
      ],
    );
    assert.equal(affinityObservationEnabled(undefined), false);
    assert.equal(affinityRetentionEnabled(undefined), false);
  });

  it("treats only the off spelling as disabled for evidence projection", () => {
    assert.equal(affinityModeIsOff("off"), true);
    for (const mode of AFFINITY_MODE_NAMES.filter((name) => name !== "off")) assert.equal(affinityModeIsOff(mode), false);
    assert.equal(affinityModeIsOff("invalid" as never), false, "an out-of-contract value stays unknown, not disabled");
  });

  it("projects an explicit mode unchanged on every surface", () => {
    assert.deepEqual(resolvePiAffinityMode("observe", "auto"), { mode: "observe", source: "config" });
    assert.deepEqual(resolvePiAffinityMode("off", "auto"), { mode: "off", source: "config" });
    assert.deepEqual(resolvePiAffinityMode("retain-within-tier", "physical"), { mode: "retain-within-tier", source: "config" });
  });
});
