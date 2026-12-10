"""Instrument disposable #552 source and its actual bundled Pi RPC owner."""

import difflib
import json
import sys
from pathlib import Path

root = Path(sys.argv[1])
evidence = Path(sys.argv[2])
evidence.mkdir(parents=True, exist_ok=True)
patch = []


def replace(source, old, new):
    if source.count(old) != 1:
        raise RuntimeError(f"diagnostic anchor not unique: {old}")
    return source.replace(old, new)


def save(path, before, after):
    patch.extend(difflib.unified_diff(
        before.splitlines(True), after.splitlines(True),
        fromfile=str(path) + ".original", tofile=str(path) + ".diagnostic",
    ))
    path.write_text(after)


path = root / "index.ts"
before = path.read_text()
source = replace(before,
    '    const result = await getPipeline(ctx).classify(text, classifierSignalFor(ctx, signal), options);\n'
    '    return classifierSessionIsCurrent(ctx.sessionManager, session, generation) ? result : { kind: "unclassified", classificationOutcome: "aborted" };',
    '''    (globalThis as any).__diag536Task?.("classifier", 1);
    try {
      const result = await getPipeline(ctx).classify(text, classifierSignalFor(ctx, signal), options);
      return classifierSessionIsCurrent(ctx.sessionManager, session, generation) ? result : { kind: "unclassified", classificationOutcome: "aborted" };
    } finally { (globalThis as any).__diag536Task?.("classifier", -1); }''')
source = replace(source, '      void runProbe(ctx, {',
    '      (globalThis as any).__diag536Task?.("bootstrap", 1);\n'
    '      const diagnosticProbe = runProbe(ctx, {')
source = replace(source,
    '      return true;\n    }).catch(() => false).then((ready) => {',
    '      void diagnosticProbe.finally(() => (globalThis as any).__diag536Task?.("bootstrap", -1));\n'
    '      return true;\n    }).catch(() => false).then((ready) => {')
source = replace(source,
    '  pi.on("session_shutdown", async (_event, ctx) => {',
    '  pi.on("session_shutdown", async (_event, ctx) => {\n'
    '    (globalThis as any).__diag536Stage?.("bifrost-shutdown-start", { bootstrapRecords: autoBootstrapRecords.size, classifierSessions: classifierSessions.size });')
source = replace(source, '    await flushDebug();\n  });',
    '    await flushDebug();\n'
    '    (globalThis as any).__diag536Stage?.("bifrost-shutdown-end", { bootstrapRecords: autoBootstrapRecords.size, classifierSessions: classifierSessions.size });\n  });')
save(path, before, source)

hits = []
chunks = root / "node_modules/@earendil-works/pi-coding-agent/dist/bundle/chunks"
for path in chunks.glob("*.js"):
    source = path.read_text()
    if "async function shutdown(exitCode=0,signal){" in source:
        hits.append((path, source))
if len(hits) != 1:
    raise RuntimeError(f"expected one executed RPC bundle, found {len(hits)}")
path, before = hits[0]
start = before.index("async function shutdown(exitCode=0,signal){")
end = before.index("async function checkShutdownRequested()", start)
body = replace(before[start:end], "{shuttingDown&&",
    '{globalThis.__diag536Stage?.("host-shutdown-call",{reentry:shuttingDown});shuttingDown&&')
body = replace(body, "await runtimeHost.dispose(),",
    'globalThis.__diag536Stage?.("host-dispose-start"),await runtimeHost.dispose(),globalThis.__diag536Stage?.("host-dispose-end"),')
(evidence / "runtime-original.js").write_text(before)
(evidence / "runtime-path.json").write_text(json.dumps(str(path)))
save(path, before, before[:start] + body + before[end:])
(evidence / "diagnostic.patch").write_text("".join(patch))
