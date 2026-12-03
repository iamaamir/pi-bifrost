import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { test } from "node:test";
import { stagePackage, packIsolated, packageCommand, removePackageScope, assertDependencyPackReadOnly } from "./fixtures/isolated-package.mjs";

const root = realpathSync(fileURLToPath(new URL("..", import.meta.url)));
const helper = join(root, "tests/fixtures/isolated-package.mjs");
const execute = promisify(execFile);
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const candidateBlob = "fc4feb6eb24fccdb036708aea4d76c1d8b0a00bb";
const worker = `
const [helper, root, scope] = process.argv.slice(1);
const { packIsolated } = await import(helper);
const result = packIsolated(root, scope, scope, scope, 90000);
console.log(JSON.stringify(result));
`;
const compilerBarrier = `
const fs = require("node:fs");
const path = require("node:path");
if (process.argv[1]?.replaceAll("\\\\", "/").endsWith("/typescript/bin/tsc")) {
  const dir = process.env.BIFROST_RESEARCH_BARRIER;
  fs.writeFileSync(path.join(dir, process.env.BIFROST_RESEARCH_WRITER), JSON.stringify({cwd: process.cwd(), pid: process.pid}));
  const until = Date.now() + 45000;
  while (fs.readdirSync(dir).length !== 3) {
    if (Date.now() >= until) throw new Error("real compiler barrier timed out");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
  }
}
`;

function manifestDigest(directory) {
  const hash = createHash("sha256");
  function walk(path, relative = "") {
    for (const entry of readdirSync(path, { withFileTypes: true }).sort((a,b)=>a.name.localeCompare(b.name))) {
      const rel = join(relative, entry.name);
      const file = join(path, entry.name);
      const stat = lstatSync(file);
      hash.update(rel + "\0" + stat.mode + "\0");
      if (entry.isDirectory()) walk(file, rel);
      else if (entry.isFile()) hash.update(readFileSync(file));
      else throw new Error("unexpected linked/special dependency input " + rel);
    }
  }
  walk(directory);
  return hash.digest("hex");
}

function dependencyInventory(source) {
  const seen = new Map();
  const queue = [...Object.keys(JSON.parse(readFileSync(join(source, "package.json"), "utf8")).dependencies ?? {})];
  while (queue.length) {
    const name = queue.shift();
    if (seen.has(name)) continue;
    const path = join(source, "node_modules", ...name.split("/"));
    const manifest = JSON.parse(readFileSync(join(path, "package.json"), "utf8"));
    assertDependencyPackReadOnly(manifest);
    seen.set(name, { path, version: manifest.version });
    queue.push(...Object.keys(manifest.dependencies ?? {}));
  }
  return seen;
}

test("research #391: exact candidate isolates concurrent real compilers, detects shared-output fault and retains timed-out scope", {
  skip: !process.env.BIFROST_ACCEPTANCE_ARTIFACT_DIR || process.platform !== "linux",
  timeout: 240000,
}, async () => {
  assert.equal(execFileSync("git", ["hash-object", helper], {cwd: root, encoding: "utf8"}).trim(), candidateBlob);
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), "bifrost-isolation-proof-")));
  const source = join(scratch, "source");
  const receipt = { candidateBlob, controls: {}, faults: [], errors: [] };
  const artifact = join(process.env.BIFROST_ACCEPTANCE_ARTIFACT_DIR, "isolation-candidate-proof.json");
  const save = () => writeFileSync(artifact, JSON.stringify(receipt, null, 2));
  const scope = (name) => {const path = join(scratch, name); mkdirSync(path); return path;};
  const inventory = (packed) => packed.files.map(({path, mode, size}) => ({path, mode, size})).sort((a,b)=>a.path.localeCompare(b.path));
  const digest = (where, packed) => sha(readFileSync(join(where, packed.filename)));
  async function control(name, run) {
    try { await run(); } catch (error) {receipt.errors.push({name, message: String(error)});}
    finally {save();}
  }
  let allSettled = false;
  try {
    stagePackage(root, source);
    execFileSync("git", ["init", "-q"], {cwd:source});
    execFileSync("git", ["add", "."], {cwd:source});
    const deps = dependencyInventory(source);
    const compiler = realpathSync(join(source, "node_modules/typescript"));
    const before = Object.fromEntries([...deps].map(([name, {path}]) => [name, manifestDigest(path)]));
    before.typescript = manifestDigest(compiler);
    const log = join(scratch, "network.log");
    writeFileSync(log, "");
    const env = {...process.env, NODE_OPTIONS: "--require=" + join(root,"scripts/test-outbound-guard.cjs"),
      BIFROST_TEST_NETWORK_VIOLATIONS: log, BIFROST_TEST_DENY_ALL:"1"};
    delete env.BIFROST_TEST_ALLOWED_ORIGIN;
    delete env.BIFROST_TEST_ALLOW_LOOPBACK;
    const barrier = scope("compiler-barrier");
    const preload = join(scratch,"compiler-barrier.cjs");
    writeFileSync(preload, compilerBarrier);
    const a = scope("pack-a"), b = scope("pack-b");
    const barrierEnv = (name) => ({...env, NODE_OPTIONS: env.NODE_OPTIONS + " --require=" + preload,
      BIFROST_RESEARCH_BARRIER:barrier, BIFROST_RESEARCH_WRITER:name});
    const launch = (command, args, cwd, childEnv) => execute(command,args,{cwd,env:childEnv,timeout:110000,maxBuffer:4*1024*1024});
    let first;
    await control("real concurrent compilers", async () => {
      const jobs = await Promise.allSettled([
        launch(process.execPath,[join(source,"scripts/build-router.mjs")],source,barrierEnv("root")),
        launch(process.execPath,["--input-type=module","-e",worker,pathToFileURL(helper).href,source,a],root,barrierEnv("a")),
        launch(process.execPath,["--input-type=module","-e",worker,pathToFileURL(helper).href,source,b],root,barrierEnv("b")),
      ]);
      for(const job of jobs) if(job.status==="rejected") throw job.reason;
      const entries = Object.fromEntries(["root","a","b"].map(name=>[name,JSON.parse(readFileSync(join(barrier,name),"utf8"))]));
      assert.equal(entries.root.cwd,source);
      assert.equal(entries.a.cwd,join(a,"package-source"));
      assert.equal(entries.b.cwd,join(b,"package-source"));
      assert.equal(new Set(Object.values(entries).map(x=>x.pid)).size,3);
      for(const dir of [source,join(a,"package-source"),join(b,"package-source")]) {
        assert.ok(existsSync(join(dir,"dist/router/router.js")));
        assert.ok(existsSync(join(dir,"dist/router/router.d.ts")));
      }
      first=JSON.parse(jobs[1].value.stdout.trim());
      const second=JSON.parse(jobs[2].value.stdout.trim());
      assert.deepEqual(inventory(first),inventory(second));
      assert.equal(digest(a,first),digest(b,second));
      receipt.controls.overlap={compilerCount:3,distinctRoots:true,archiveFiles:first.files.length,digest:digest(a,first)};
    });
    const baseline=scope("native-baseline");
    await control("native archive equivalence",async()=>{
      assert.ok(first,"concurrent archive control missing");
      const {stdout}=await launch("npm",["pack","--json","--offline","--cache",baseline,"--pack-destination",baseline],source,env);
      const packed=JSON.parse(stdout)[0];
      assert.deepEqual(inventory(first),inventory(packed));
      assert.equal(digest(a,first),digest(baseline,packed));
      receipt.controls.archive={identical:true,sha256:digest(baseline,packed)};
    });
    await control("shared-output fault and restoration",async()=>{
      const marker=join(source,"dist/router/ownership-marker");
      writeFileSync(marker,"owned root output");
      const invariant=()=>assert.equal(readFileSync(marker,"utf8"),"owned root output","private pack must preserve original output marker");
      const check=async(path,name)=>{
        const dir=scope(name);
        await launch(process.execPath,["--input-type=module","-e",worker,pathToFileURL(path).href,source,dir],root,env);
      };
      await check(helper,"marker-pristine"); invariant();
      const bytes=readFileSync(helper,"utf8");
      assert.equal(bytes.split("cwd: stage").length,2);
      const mutant=join(scratch,"mutant.mjs");
      writeFileSync(mutant,bytes.replace("cwd: stage","cwd: root"));
      await check(mutant,"marker-mutant");
      assert.equal(existsSync(marker),false,"shared-root mutation must replace root output");
      // Apply exactly the same invariant to the fault, including missing marker.
      assert.throws(invariant, {code:"ENOENT"});
      receipt.faults.push({fault:"pack cwd uses original root",assertion:"private pack must preserve original output marker",outcome:"RED"});
      writeFileSync(mutant,bytes);
      assert.equal(sha(readFileSync(mutant)),sha(readFileSync(helper)));
      writeFileSync(marker,"owned root output");
      await check(mutant,"marker-restored"); invariant();
      receipt.controls.marker={pristine:"GREEN",mutant:"RED",restored:"GREEN"};
    });
    await control("actual dependency packs",async()=>{
      const cache=scope("dependency-cache");
      for(const [name,{path}] of deps) {
        await launch("npm",["pack","--json","--offline","--cache",cache,"--pack-destination",cache,path],source,env);
        assert.equal(manifestDigest(path),before[name],name+" changed during dependency packaging");
      }
      assert.equal(manifestDigest(compiler),before.typescript,"linked compiler changed");
      receipt.controls.dependencies={versions:Object.fromEntries([...deps].map(([n,x])=>[n,x.version])),unchanged:true};
    });
    await control("actual npm timeout",()=>{
      const hold=scope("timeout");
      writeFileSync(join(hold,"package.json"),JSON.stringify({scripts:{hold:"node hold.cjs"}}));
      writeFileSync(join(hold,"hold.cjs"),"require('node:fs').writeFileSync('entered', String(process.pid));setTimeout(()=>{},7000);");
      const start=performance.now();
      assert.throws(()=>packageCommand(hold,["run","hold"],{cwd:hold,env,timeout:4000,stdio:"ignore"}),{code:"ETIMEDOUT"});
      assert.ok(existsSync(join(hold,"entered")),"real timed-out command never started");
      removePackageScope(hold);
      assert.ok(existsSync(join(hold,".package-command-pending")),"uncertain private fixture must remain");
      receipt.controls.timeout={elapsedMs:performance.now()-start,retained:true,scope:"bounded synthetic npm child; no claim of general descendant settlement"};
    });
    assert.equal(readFileSync(log,"utf8"),"","unexpected outbound attempts");
    receipt.networkViolations=0;
    save();
    assert.deepEqual(receipt.errors,[]);
    allSettled=true;
  } finally {
    // The timeout control deliberately leaves its owned scope for inspection.
    // Do not delete uncertain child state or shared dependencies.
    console.log(JSON.stringify(receipt));
    if (allSettled) console.log("Research scratch retained for timeout control: "+scratch);
    else console.error("Research scratch retained after uncertain failure: "+scratch);
  }
});
