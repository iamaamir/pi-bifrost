import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

test("package manifest preserves the Pi extension and opts into a narrow router subpath", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.deepEqual(pkg.pi.extensions, ["./index.ts"]);
  assert.deepEqual(pkg.exports["./router"], {
    types: "./dist/router/router-entry.d.ts",
    import: "./dist/router/router-entry.js",
  });
  assert.deepEqual(pkg.exports["./*"], "./*", "legacy package subpaths stay mapped");
  // The narrow facade hides the internal compiler without breaking existing import paths.
  assert.equal(pkg.exports["./router.ts"], "./router-entry.ts");
  assert.equal(pkg.exports["./dist/router/router.js"], pkg.exports["./router"].import);
  assert.equal(pkg.exports["./dist/router/router.d.ts"], pkg.exports["./router"].types);
  assert.equal(pkg.exports["./routing.ts"], "./routing-legacy.ts");
  assert.equal(pkg.exports["./dist/router/routing.js"], "./dist/router/routing-legacy.js");
  assert.equal(pkg.exports["./dist/router/routing.d.ts"], "./dist/router/routing-legacy.d.ts");
  assert.equal(pkg.exports["./classification-pipeline.ts"], "./classification-host.ts");
  assert.equal(pkg.exports["./dist/router/classification-pipeline.js"], "./dist/router/classification-host.js");
  assert.equal(pkg.exports["./dist/router/classification-pipeline.d.ts"], "./dist/router/classification-host.d.ts");
  for (const included of ["*.ts", "dist/router/", "bifrost.json", "schema.json", "examples/", "docs/router-api.md"]) {
    assert.ok(pkg.files.includes(included), `package files must include ${included}`);
  }
  assert.equal(pkg.files.includes("scripts/"), false);
  assert.equal(pkg.files.includes("tests/"), false);
});
