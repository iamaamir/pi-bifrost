import pathlib, sys
path = pathlib.Path(sys.argv[1])
source = path.read_text()
start = '  pi.on("session_shutdown", async (_event, ctx) => {\n'
end = '\n  pi.on("agent_start",'
assert source.count(start) == 1
prefix, rest = source.split(start)
body, suffix = rest.split(end, 1)
def mark(name):
    return '    (globalThis as any).__diag536Stage?.("' + name + '");\n'
def replace_once(before, after):
    global body
    assert body.count(before) == 1, before
    body = body.replace(before, after)
for line, name in [
    ('    retireAllowanceBinding();\n', 'retire-allowance'),
    ('    cancelAutoBootstrap(ctx.sessionManager);\n', 'cancel-bootstrap'),
    ('    await cleanupProviderTrials(ctx.sessionManager);\n', 'provider-trials'),
    ('    await flushDebug();\n', 'flush-debug'),
]:
    replace_once(line, mark(name + '-start') + line + mark(name + '-end'))
line = '    if (reliabilityV2Enabled()) await cleanupV2Receipts(ctx.sessionManager);\n'
replace_once(line, '    if (reliabilityV2Enabled()) {\n' + mark('v2-receipts-start') + '      await cleanupV2Receipts(ctx.sessionManager);\n' + mark('v2-receipts-end') + '    }\n')
body = mark('bifrost-shutdown-start') + body
assert body.endswith('  });\n')
body = body[:-len('  });\n')] + mark('bifrost-shutdown-end') + '  });\n'
path.write_text(prefix + start + body + end + suffix)
