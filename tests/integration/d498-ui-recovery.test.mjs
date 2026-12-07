import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { it } from 'node:test';
import { runControlledFault } from '../fixtures/controlled-source-fault.mjs';
import { REPO_ROOT } from '../fixtures/faux-harness.mjs';

const PYTHON = `
import importlib.util, pathlib, sys, tempfile
root = pathlib.Path(sys.argv[1])
spec = importlib.util.spec_from_file_location("ui_smoke", root / "scripts/ui-smoke.py")
module = importlib.util.module_from_spec(spec)
sys.modules["ui_smoke"] = module
spec.loader.exec_module(module)
module.ROOT = root
module.PI = str(root / "node_modules/.bin/pi")
module.FAKE_SERVER = root / "scripts/fake-provider-server.mjs"
module.OUTBOUND_GUARD = root / "scripts/test-outbound-guard.cjs"
run = module.run_captures
def focused(cases, cancel, *, workers):
    selected = [case for case in cases if case[0] == "dimout-automatic-recovery"]
    assert len(selected) == 1
    return run(selected, cancel, workers=1)
module.run_captures = focused
with tempfile.TemporaryDirectory(prefix="d498-live-widget-") as directory:
    module.OUT = pathlib.Path(directory)
    raise SystemExit(module.main())
`;

it('CR504 native healthy response clears a live pressure widget', { timeout: 120_000 }, () => {
  execFileSync('python3', ['-B', '-c', PYTHON, REPO_ROOT], { cwd: REPO_ROOT, timeout: 100_000, encoding: 'utf8', stdio: 'pipe' });
});

it('CR504 fault control: healthy widget removal', { timeout: 240_000 }, async () => {
  await runControlledFault({ root: REPO_ROOT, testFile: 'tests/integration/d498-ui-recovery.test.mjs', targetFile: 'index.ts',
    testName: 'CR504 native healthy response clears a live pressure widget',
    expectedRed: "obsolete 'Bifrost · Allowance pressure'",
    mutation(source) {
      const needle = 'const dimoutObservations = createDimoutObservations();';
      assert.equal(source.split(needle).length, 2);
      // Disable healthy removal, but keep the owner's original idle-expiry timer intact.
      return source.replace(needle, `${needle}
  const originalObservationUpdate = dimoutObservations.update;
  dimoutObservations.update = (...args) => { if (args[3]?.reason !== "above_threshold") originalObservationUpdate(...args); };
  dimoutObservations.assess = () => {};`);
    },
  });
});
