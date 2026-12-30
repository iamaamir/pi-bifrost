import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import {
  classifierStatusPanel,
  type ClassifierStatusFacts,
} from "../ui/classifier-status.ts";
import { summaryPanel, summaryText } from "../ui/summary-panel.ts";

const theme = {
  fg: (_role: string, text: string) => text,
  bg: (_role: string, text: string) => text,
  bold: (text: string) => text,
} as never;

function facts(overrides: Partial<ClassifierStatusFacts> = {}): ClassifierStatusFacts {
  return {
    enablement: { enabled: true, source: "configuration" },
    configured: true,
    readiness: "ready",
    backend: {
      name: "typesafe",
      auto: true,
      reason: "env key detected",
      model: "jev-1.13.0",
      endpoint: "https://api.typesafe.ai/v1/systemone",
      minConfidence: 0.8,
      credential: "environment",
      fallback: "prompt",
      fallbackModel: "fixture/classifier",
    },
    activity: { observations: 12, outcomes: { success: 10, low_confidence: 2 }, averageLatencyMs: 850, attempts: 14 },
    ...overrides,
  };
}

describe("classifier status panel", () => {
  it("shows the answer first, then settings, then persisted activity", () => {
    const lines = summaryText(classifierStatusPanel(facts()));
    // Label width follows the longest label ("Minimum confidence"), plus the
    // two-column gap from docs/ui-design-system.md.
    const row = (label: string, value: string) => label.padEnd(20) + value;
    assert.deepEqual(lines, [
      row("Status", "On · ready (configuration)"),
      "",
      row("Configured", "On"),
      row("Backend", "auto: typesafe (env key detected)"),
      row("Model", "jev-1.13.0"),
      row("Endpoint", "https://api.typesafe.ai/v1/systemone"),
      row("Minimum confidence", "0.8"),
      row("Credential", "environment"),
      row("Fallback", "prompt"),
      row("Fallback model", "fixture/classifier"),
      "",
      row("Activity", "12 observations (persisted aggregate)"),
      row("Outcomes", "low_confidence 2 · success 10"),
      row("Average latency", "850 ms (14 attempts)"),
    ]);
  });

  it("keeps prompt-backend settings and omits direct-backend-only rows", () => {
    const lines = summaryText(
      classifierStatusPanel(
        facts({
          backend: {
            name: "prompt",
            auto: false,
            reason: "explicit config",
            model: "fixture/classifier",
            endpoint: "registry",
            method: "auto",
          },
          activity: undefined,
        }),
      ),
    );
    assert(lines.includes("Backend     prompt"));
    assert(lines.includes("Model       fixture/classifier"));
    assert(lines.includes("Endpoint    registry"));
    assert(lines.includes("Method      auto"));
    assert(!lines.some((line) => line.startsWith("Minimum confidence")));
    assert(!lines.some((line) => line.startsWith("Activity")));
  });

  it("names the legacy conflict and the fail-closed runtime state", () => {
    const conflict = summaryText(
      classifierStatusPanel(
        facts({
          enablement: {
            enabled: false,
            source: "legacy-conflict",
            legacyConflict: { saved: true, configured: false },
          },
          conflictNote: "configured off takes precedence; /bifrost classifier on overrides only this session",
          configured: false,
          readiness: "inactive",
        }),
      ),
    );
    assert.match(conflict[0]!, /^Status\s+Off · inactive \(legacy-conflict\)$/);
    assert.equal(
      conflict[1],
      "! Legacy saved classifierEnabled=true conflicts with configured=false; configured off takes precedence; /bifrost classifier on overrides only this session",
    );

    const invalid = summaryText(
      classifierStatusPanel(
        facts({
          enablement: { enabled: false, source: "runtime-state-invalid", runtimeStateIssue: "invalid-json" },
          readiness: "blocked",
        }),
      ),
    );
    assert.match(invalid[0]!, /^Status\s+Off · blocked \(runtime-state-invalid\)$/);
    assert.match(
      invalid[1]!,
      /^✗ Classification is paused because \.pi\/bifrost-state\.json is unreadable or invalid \(invalid-json\)\./,
    );
    assert.match(invalid[1]!, /then run \/bifrost reload\.$/);
  });

  it("labels the latency sample and keeps a bare average without one", () => {
    const one = summaryText(
      classifierStatusPanel(facts({ activity: { observations: 1, outcomes: { success: 1 }, averageLatencyMs: 640, attempts: 1 } })),
    );
    assert(one.includes("Average latency".padEnd(20) + "640 ms (1 attempt)"));

    const unlabelled = summaryText(
      classifierStatusPanel(facts({ activity: { observations: 1, outcomes: { success: 1 }, averageLatencyMs: 640 } })),
    );
    assert(unlabelled.includes("Average latency".padEnd(20) + "640 ms"));
  });

  it("uses the theme roles the design system assigns to each part", () => {
    const roles: Array<[string, string]> = [];
    const recording = {
      fg: (role: string, text: string) => {
        roles.push([role, text]);
        return text;
      },
      bg: (role: string, text: string) => {
        roles.push([`bg:${role}`, text]);
        return text;
      },
      bold: (text: string) => text,
    } as never;
    summaryPanel(
      recording,
      classifierStatusPanel(
        facts({
          enablement: { enabled: false, source: "runtime-state-invalid", runtimeStateIssue: "invalid-json" },
          readiness: "blocked",
        }),
      ),
    ).render(120);

    assert(roles.some(([role, text]) => role === "accent" && text.includes("classifier status")));
    assert(roles.some(([role, text]) => role === "dim" && /^─+$/.test(text)));
    assert(roles.some(([role, text]) => role === "muted" && text === "Status"));
    assert(roles.some(([role, text]) => role === "text" && text.startsWith("Off · blocked")));
    // The error marker carries the severity; the sentence stays body-colored.
    assert(roles.some(([role, text]) => role === "error" && text === "✗ "));
    assert(roles.some(([role, text]) => role === "text" && text.startsWith("Classification is paused")));
    assert(roles.some(([role]) => role === "bg:toolPendingBg"));
  });

  it("wraps the title instead of overflowing a narrow panel", () => {
    const wide = summaryPanel(theme, classifierStatusPanel(facts())).render(40);
    assert(wide.filter((line) => line.includes("Bifrost · classifier status")).length === 1);

    const narrow = summaryPanel(theme, classifierStatusPanel(facts())).render(27);
    for (const line of narrow) {
      assert.ok(visibleWidth(line) <= 27, `27-wide render overflowed: ${JSON.stringify(line)}`);
    }
    // Box pads each line, so compare the trimmed heading lines.
    assert.equal(narrow[1]?.trim(), "Bifrost · classifier");
    assert.equal(narrow[2]?.trim(), "status");
  });

  it("keeps a message and its marker inside a very narrow panel", () => {
    for (const outer of [24, 18]) {
      const lines = summaryPanel(theme, classifierStatusPanel(
        facts({
          enablement: { enabled: false, source: "runtime-state-invalid", runtimeStateIssue: "invalid-shape" },
          readiness: "blocked",
        }),
      )).render(outer);
      for (const line of lines) {
        assert.ok(visibleWidth(line) <= outer, `${outer}-wide render overflowed: ${JSON.stringify(line)}`);
      }
      // The body is narrower than "Classification", so the word may break; the
      // marker and the sentence must still survive the wrap.
      const text = lines.join("\n");
      assert.match(text, /✗/);
      assert.match(text, /paused/);
    }
  });

  it("renders every line inside the available width", () => {
    for (const width of [120, 60, 40]) {
      const lines = summaryPanel(theme, classifierStatusPanel(facts())).render(width);
      for (const line of lines) {
        assert.ok(visibleWidth(line) <= width, `${width}-wide render overflowed: ${JSON.stringify(line)}`);
      }
      const text = lines.join("\n");
      assert.match(text, /Bifrost · classifier status/);
      assert.match(text, /Status/);
      assert.match(text, /On · ready/);
    }
  });

  it("keeps the narrow render readable after wrapping", () => {
    const lines = summaryPanel(
      theme,
      classifierStatusPanel(
        facts({ enablement: { enabled: false, source: "configuration", runtimeStateIssue: "invalid-shape" }, readiness: "blocked" }),
      ),
    ).render(40);
    const text = lines.join("\n");
    assert.match(text, /Status/);
    assert.match(text, /Off ·/);
    assert.match(text, /blocked \(configuration\)/);
    assert.match(text, /Classification is paused/);
    assert.match(text, /Endpoint/);
  });
});

it("shows the configured native history cap and the last-observed caveat", () => {
  for (const count of [1, 3, 10]) {
    const panel = classifierStatusPanel(facts({
      contextEvidence: [{ source: "classifier_context", status: "available", reason: "native_api_last_observed",
        facts: { configured: true, availability: "eligible", witness: "settled", maxExchanges: count } }],
    }));
    const text = summaryText(panel).join("\n");
    assert.match(text, new RegExp(`up to ${count} settled exchanges; last observed adapter`));
    for (const width of [120, 60]) {
      assert.ok(summaryPanel(theme, panel).render(width).every(line => visibleWidth(line) <= width));
    }
  }
});

it("summarizes context without repeating machine states", () => {
  const panel = classifierStatusPanel(facts({
    contextEvidence: [
      { source: "classifier_context", status: "available", facts: { configured: true, availability: "eligible", witness: "settled" } },
      { source: "classifier_context_last", status: "available", facts: { history: "captured", guard: "blocked", outcome: "aborted", freshness: "previous_configuration" } },
    ],
  }));
  const text = summaryText(panel).join("\n");
  assert.match(text, /History\s+Eligible on Auto/);
  assert.match(text, /Previous exchange\s+Settled/);
  assert.match(text, /Last decision\s+Historical: History captured; send blocked; classifier aborted/);
  assert.doesNotMatch(text, /Context setting|Context availability|previous_configuration/);
  for (const width of [120, 60]) {
    assert.ok(summaryPanel(theme, panel).render(width).every(line => visibleWidth(line) <= width));
  }
});

it("offers physical TUI recovery when routing is inactive", () => {
  const panel = classifierStatusPanel(facts({ contextEvidence: [{
    source: "classifier_context", status: "disabled", reason: "routing_inactive",
    facts: { configured: true, availability: "inactive", scope: "eligible_physical" },
  }] }));
  assert.match(summaryText(panel).join("\\n"), /run \/bifrost on and \/bifrost unpin, then select Auto or use interactive physical TUI/);
});

it("reports ambiguous physical input provenance with a restart remedy", () => {
  const panel = classifierStatusPanel(facts({ contextEvidence: [{
    source: "classifier_context", status: "disabled", reason: "input_provenance_ambiguous",
    facts: { configured: true, availability: "inactive", scope: "eligible_physical" },
  }] }));
  assert.match(summaryText(panel).join("\n"), /History\s+Configured on; inactive: prompt-only for this Pi session; restart Pi to restore physical history/);
});

it("reports physical history scope without claiming Auto", () => {
  const panel = classifierStatusPanel(facts({ contextEvidence: [{
    source: "classifier_context", status: "available",
    facts: { configured: true, availability: "eligible", scope: "eligible_physical", witness: "settled", maxExchanges: 3 },
  }] }));
  const text = summaryText(panel).join("\n");
  assert.match(text, /History\s+Eligible on physical routing \(up to 3 settled exchanges\)/);
  for (const width of [120, 60, 40]) {
    assert.ok(summaryPanel(theme, panel).render(width).every(line => visibleWidth(line) <= width));
  }
});
