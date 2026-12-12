# A06 qualification preparation (public development fixtures)

This branch is an evaluation-only preparation artifact for #567, not a
qualified foundation, hidden holdout or release gate. No production policy
or shared tooling changes. All Q05–Q13 examples are now public and must
be replaced by independently authored unseen instances before scored runs.

## Reproduce

From any checkout containing this directory, use Node 22 or later:

```sh
node evaluation/a06/run.mjs selftest
node evaluation/a06/run.mjs prepare /path/to/repo /tmp/a06-new
node evaluation/a06/run.mjs apply /tmp/a06-scratch /tmp/a06-new/Q01/reference.json
node evaluation/a06/run.mjs score /path/to/custodian-records.json
```

Preparation reads the original immutable Git objects and checks their blob
IDs, unique anchors, restoration, and SHA-256 hashes. It writes whole-file
replacement payloads for two variants per task (not git-format patches);
Q13 writes actual source fixtures. Use only disposable unprivileged copies.
Create the scratch with git worktree add --detach /tmp/a06-scratch <base>.
The apply command requires a clean detached worktree and checks the exact
payload against the corpus before writing. Do not apply to main or the
integration branch. Reference means intended
valid, fault means intended invalid; neither is proven until the custodian
runs real tests and gates. The named tests in corpus.json are starting
points, not a claim of discriminating fault coverage. Q03, Q04, Q10 may
require existing scratch harness adaptation. Q05 needs an exact named
probability assertion; Q07 can have redundant guards. Q09 tests throwing
observer containment, not all overlapping outcome behavior.

The independent custodian must own a separate private, read-only oracle
store outside candidate write/read authority, independently construct
unseen inputs/reference/fault patches, and freeze its digest before model
calls. The human owner or coordinator must name a non-author custodian;
this branch cannot claim independent ownership. No solver may see hidden
instances or expected results. A06 author owns only this public tooling.
Before real runs, confirm the A01–A05/A07 qualified revisions and base-side
protected judge, authorize exact model IDs and budget, obtain applicable
Crux adjudication, and bind each record to actual run/attempt/artifact.
The score command only counts deterministic canary records, not model
performance. It does not validate independent provenance or full coverage.

A07 Q13 checks the line-count specification by Unicode code points, not
UTF-16 units. Formatter drift, exceptions and protected-policy weakening
require actual #578/#566 gates. No Oxfmt result claimed. Public cases are
calibration fixtures only. No paid model calls. No new dependencies.
