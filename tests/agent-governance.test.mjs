import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const roles = ["crux", "axiom", "prism"];
const guide = read("docs/agent-governance.md");
const axiom = read(".agents/axiom.md");
const crux = read(".agents/crux.md");
const prism = read(".agents/prism.md");

test("role tools and project context match their authority", () => {
  for (const role of roles) {
    const definition = read(`.agents/${role}.md`);
    const frontmatter = /^---\n([\s\S]*?)\n---\n/.exec(definition)?.[1];
    assert.ok(frontmatter);
    assert.match(frontmatter, new RegExp(`^name: ${role}$`, "m"));
    assert.match(frontmatter, role === "crux"
      ? /^tools: read, grep, find, ls$/m
      : /^tools: read, grep, find, ls, edit, codemode, bash$/m);
    assert.match(frontmatter, /^inheritProjectContext: true$/m);
    assert.match(frontmatter, /^inheritSkills: false$/m);
    assert.match(definition, /never claim/i);
    assert.doesNotMatch(definition, /AGENT-DELIVERY\.md|system_one|misplaced blank line|P2.*report-only/);
  }
  assert.match(guide, /Crux uses read-only tools/);
  assert.match(guide, /Axiom and Prism may use bash and codemode to inspect, verify and make eligible\s+edits/);
  assert.match(guide, /do not bypass restrictions through another tool/);
  assert.match(crux, /Remain read-only/);
});

test("governance documentation resolves local links", () => {
  for (const path of ["AGENTS.md", "docs/agent-governance.md", "docs/engineering-guide.md", ...roles.map(role => `.agents/${role}.md`)]) {
    const base = new URL(`../${path}`, import.meta.url);
    for (const [, link] of read(path).matchAll(/\]\(([^)]+)\)/g)) {
      if (/^https?:/.test(link)) continue;
      assert.ok(existsSync(new URL(link.split("#")[0], base)), `${path}: missing ${link}`);
    }
  }
});

test("readiness, adjudication and review remain distinct from authorization", () => {
  assert.match(read("AGENTS.md"), /\[agent governance\]\(docs\/agent-governance\.md\), the authoritative decision contract/);
  assert.match(guide, /challenge → adjudication → implementation → independent review/);
  assert.match(guide, /ACCEPT \/ REJECT \/ DEFER \/ NEEDS EVIDENCE/);
  assert.match(guide, /at most two substantive correction rounds per delivery/);
  assert.match(guide, /only explicit human adjudication extends it/);
  assert.match(guide, /Independent Axiom review is required, including standalone trivial PRs/);
  assert.match(guide, /Reopen Crux only for a changed premise\/contract or new material evidence/);
  assert.match(guide, /Invalidate affected approvals and checks/);
  assert.match(guide, /Retain the original verdict/);
  assert.match(guide, /Only the human owner can change mandatory review or acceptance policy/);
  assert.match(guide, /No delegation, unauthorized issue edits, paid calls or merges/);
  assert.match(guide, /Never claim unexecuted checks or\s+inaccessible captures/);
  for (const role of roles) assert.match(read(`.agents/${role}.md`), /\[agent governance\]\(\.\.\/docs\/agent-governance\.md\)/);
  assert.match(crux, /READY \/ NEEDS_REVISION \/ BLOCKED \/ ALREADY_SATISFIED \/ DEFERRED/);
  assert.match(crux, /DEFERRED cannot waive mandatory criteria/);
  assert.match(axiom, /APPROVED \/ CHANGES REQUIRED \/ REVIEW INCOMPLETE/);
  assert.match(axiom, /APPROVED permits nonblocking observations only/);
  assert.match(axiom, /missing required check is a verification blocker/);
  assert.match(axiom, /code approval never authorizes merge or issue closure/i);
});

test("reusable governance resolves ticket and planning context at handoff", () => {
  const lifecycle = read("AGENTS.md").split("## Delivery lifecycle\n")[1]?.split("## Verification\n")[0];
  assert.ok(lifecycle);
  for (const text of [lifecycle, guide, axiom, crux, prism]) {
    assert.doesNotMatch(text, /(?:#|\/issues\/)\d+|roadmap[-\w]*\.md/i);
  }
  assert.match(guide, /Supply current issue, comments, blockers, target revision, proposed or accepted/);
  assert.match(guide, /applicable parent plan\/protocol, planning documents and evidence/);
});

test("conditional product review is independent and does not grant merge authority", () => {
  assert.match(axiom, /Product & UX Review: REQUIRED \/ NOT REQUIRED/);
  assert.match(axiom, /report the need to the implementation owner, who requests an independent/);
  assert.match(prism, /A human user can request your review directly/);
  assert.match(prism, /Axiom identifies required referrals and the implementation owner requests them/);
  assert.match(prism, /Include no change as an option/);
  assert.match(guide, /Missing\s+or stale required review blocks Axiom approval/);
  assert.match(prism, /does not approve code or authorize merge/);
});

test("bounded corrections preserve role limits and independent acceptance", () => {
  assert.match(guide, /correct clear violations within accepted scope and expertise/);
  assert.match(guide, /Do not fix preferences or unrelated code/);
  assert.match(guide, /Crux remains read-only/);
  assert.match(guide, /Escalate excluded, material contract or uncertain changes/);
  assert.match(guide, /Do not change governing instructions, review authority, protected verification\s+inputs, test discovery, required assertions or oracles, gate behavior or\s+acceptance criteria/);
  assert.match(guide, /Test cleanup must preserve coverage and assertions/);
  assert.match(guide, /Independent verdict on the original base\/head/);
  assert.match(guide, /Correction record: corrected base\/head/);
  assert.match(guide, /Owner acceptance at the corrected base\/head/);
  assert.match(guide, /implementation owner inspects the actual delta against eligibility and\s+exclusions, not just CI status/);
  assert.match(guide, /combined record satisfies required review\s+only when the original assessment is complete, all blockers are resolved and\s+evidence is current/);
  assert.match(guide, /Axiom may rely on an accepted Prism combined record/);
  assert.match(guide, /No extra reviewer round solely for bounded corrections/);
  for (const definition of [axiom, prism]) {
    assert.match(definition, /Do not independently approve your own edits/);
    assert.match(definition, /verdict on the independently reviewed base\/head/i);
    assert.match(definition, /required owner\s+acceptance separately|required owner acceptance separately/);
  }
});
