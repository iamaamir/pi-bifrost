import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const roles = ["crux", "axiom", "prism"];

test("governance roles declare independent file-reading tools and project context", () => {
  for (const role of roles) {
    const text = read(`.agents/${role}.md`);
    const frontmatter = /^---\n([\s\S]*?)\n---\n/.exec(text)?.[1];
    assert.ok(frontmatter, `${role} needs closed frontmatter`);
    assert.match(frontmatter, new RegExp(`^name: ${role}$`, "m"));
    assert.match(frontmatter, role === "crux"
      ? /^tools: read, grep, find, ls$/m
      : /^tools: read, grep, find, ls, edit$/m);
    assert.match(frontmatter, /^inheritProjectContext: true$/m);
    assert.match(frontmatter, /^inheritSkills: false$/m);
    assert.match(text, /never claim/i);
    assert.doesNotMatch(text, /AGENT-DELIVERY\.md|system_one|misplaced blank line|P2.*report-only/);
  }
});

test("governance documentation resolves local links", () => {
  for (const path of ["AGENTS.md", "docs/agent-governance.md", ...roles.map(role => `.agents/${role}.md`)]) {
    const base = new URL(`../${path}`, import.meta.url);
    for (const [, link] of read(path).matchAll(/\]\(([^)]+)\)/g)) {
      if (/^https?:/.test(link)) continue;
      assert.ok(existsSync(new URL(link.split("#")[0], base)), `${path}: missing ${link}`);
    }
  }
});

test("readiness, adjudication and review remain distinct from authorization", () => {
  const guide = read("docs/agent-governance.md");
  const challenger = read(".agents/crux.md");
  const axiom = read(".agents/axiom.md");
  assert.match(read("AGENTS.md"), /\[agent governance\]\(docs\/agent-governance\.md\), the authoritative decision contract/);
  assert.match(guide, /challenge → adjudication → implementation → independent review/);
  assert.match(guide, /ACCEPT \/ REJECT \/ DEFER \/ NEEDS EVIDENCE/);
  assert.match(guide, /at most two substantive correction rounds/);
  assert.match(guide, /Independent Axiom review is required, including standalone trivial PRs/);
  assert.match(guide, /Do not reopen Crux for an in-scope Axiom correction/);
  assert.match(guide, /never present an old verdict as current/);
  assert.match(guide, /Never waive a required gate or restart roles to evade the bound/);
  assert.match(guide, /Reviewers must not edit issues, run shell commands, delegate, call paid providers or merge/);
  assert.match(guide, /Crux must not edit files/);
  assert.match(guide, /never claim unexecuted checks or inaccessible captures/);
  for (const role of roles) assert.match(read(`.agents/${role}.md`), /\[agent governance\]\(\.\.\/docs\/agent-governance\.md\)/);
  assert.match(challenger, /READY \/ NEEDS_REVISION \/ BLOCKED \/ ALREADY_SATISFIED \/ DEFERRED/);
  assert.match(challenger, /DEFERRED cannot waive mandatory criteria/);
  assert.match(axiom, /APPROVED \/ CHANGES REQUIRED \/ REVIEW INCOMPLETE/);
  assert.match(axiom, /APPROVED permits nonblocking observations/);
  assert.match(axiom, /missing required check is a verification blocker/);
  assert.match(axiom, /code approval never authorizes merge or issue closure/);
});


test("reusable governance resolves ticket and planning context at handoff", () => {
  const lifecycle = read("AGENTS.md").split("## Delivery lifecycle\n")[1]?.split("## Verification\n")[0];
  assert.ok(lifecycle);
  for (const text of [lifecycle, read("docs/agent-governance.md"), ...roles.map(role => read(`.agents/${role}.md`))]) {
    assert.doesNotMatch(text, /(?:#|\/issues\/)\d+|roadmap[-\w]*\.md/i);
  }
});

test("conditional product review is independent and does not grant merge authority", () => {
  const axiom = read(".agents/axiom.md");
  const specialist = read(".agents/prism.md");
  const guide = read("docs/agent-governance.md");
  assert.match(axiom, /Product & UX Review: REQUIRED \/ NOT REQUIRED/);
  assert.match(axiom, /report the need to the implementation owner, who requests an independent/);
  assert.match(specialist, /A human user can request your review directly/);
  assert.match(specialist, /Axiom identifies required referrals and the implementation owner requests them/);
  assert.match(specialist, /Include no change as an option/);
  assert.match(guide, /Axiom cannot approve when a required review is missing or stale/);
  assert.match(specialist, /does not approve code or authorize merge/);
});

test("bounded corrections preserve reviewer roles and independent acceptance", () => {
  const guide = read("docs/agent-governance.md");
  assert.match(guide, /Correct a clear violation directly/);
  assert.match(guide, /Do not fix optional preferences or unrelated code/);
  assert.match(guide, /Crux remains read-only/);
  assert.match(guide, /implementation\s+owner may accept bounded corrections after checking their diff and evidence/);
  assert.match(guide, /Material or uncertain changes require independent review/);
  assert.match(guide, /must not change governing instructions, review authority,/);
  assert.match(guide, /protected verification inputs, test discovery, required assertions or oracles,/);
  assert.match(guide, /gate behavior or acceptance criteria/);
  assert.match(guide, /Inspect the actual delta against eligibility and exclusions/);
  assert.match(guide, /Independent verdict on the original base\/head/);
  assert.match(guide, /Correction record: corrected base\/head/);
  assert.match(guide, /Owner acceptance at the corrected base\/head/);
  assert.match(guide, /combined record satisfies the required review/);
  assert.match(guide, /original assessment is complete, every\s+blocking finding is resolved/);
  assert.match(guide, /original CHANGES REQUIRED verdict stays historical/);
  assert.match(guide, /Axiom may rely on the combined record above once the owner has accepted it/);
  for (const role of ["axiom", "prism"]) {
    const definition = read(`.agents/${role}.md`);
    assert.match(definition, /Do not independently approve your own edits/);
    assert.match(definition, /verdict on the independently reviewed base\/head/i);
    assert.match(definition, /required owner acceptance separately/);
  }
});
