import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parseVersion, bumpVersion } from "../scripts/release.mjs";

describe("release script helpers", () => {
  it("parses strict X.Y.Z versions", () => {
    assert.deepEqual(parseVersion("1.2.3"), { major: 1, minor: 2, patch: 3 });
    assert.deepEqual(parseVersion("0.0.0"), { major: 0, minor: 0, patch: 0 });
    assert.deepEqual(parseVersion("99.99.99"), { major: 99, minor: 99, patch: 99 });
    for (const value of ["1.2", "not-semver", "1.2.3.4", "", "v1.2.3", "01.2.3", "9007199254740992.0.0", "999999999999999999999.0.0"]) {
      assert.throws(() => parseVersion(value), /Invalid version/);
    }
  });

  it("bumps patch, minor, and major", () => {
    assert.equal(bumpVersion("1.2.3", "patch"), "1.2.4");
    assert.equal(bumpVersion("1.2.3", "minor"), "1.3.0");
    assert.equal(bumpVersion("1.2.3", "major"), "2.0.0");
    assert.equal(bumpVersion("0.0.1", "patch"), "0.0.2");
    assert.equal(bumpVersion("0.0.1", "minor"), "0.1.0");
    assert.equal(bumpVersion("0.0.1", "major"), "1.0.0");
    assert.throws(() => bumpVersion("1.2.3", "revision"), /Unknown bump type/);
    assert.throws(() => bumpVersion("9007199254740991.0.0", "major"), /safe integers/);
  });
});
