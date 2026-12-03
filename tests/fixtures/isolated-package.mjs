import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

function gitPaths(root, args) {
  return execFileSync("git", ["ls-files", "-z", ...args], { cwd: root, encoding: "utf8" }).split("\0").filter(Boolean);
}

// Stable working-tree inputs, not a HEAD snapshot. Git-ignored inputs are
// unsupported; reject ignored candidates in the repository's source/package
// layout without copying their contents. Generated/private directories are
// outside the supported input contract.
export function stagePackage(root, destination) {
  root = realpathSync(root);
  const ignored = gitPaths(root, ["--others", "--ignored", "--exclude-standard", "--",
    ":(glob)*.ts", ":(glob)*.json", ":(glob)*.md", ".npmignore", ".npmrc",
    ":(icase,glob)license*", ":(icase,glob)licence*", ":(icase,glob)copying*", ":(icase,glob)readme*",
    "modules/", "ui/", "examples/", "skills/", "scripts/", "docs/router-api.md"]);
  if (ignored.length) throw new Error("Package isolation does not support ignored source/package inputs; remove them or use a separate clean worktree.");
  const files = new Set(gitPaths(root, ["--cached", "--others", "--exclude-standard"]));
  mkdirSync(destination, { mode: 0o700 });
  for (const file of files) {
    if (/^(?:node_modules|dist|\.git|\.pi|coverage|screenshots)(?:\/|$)/u.test(file)) continue;
    const source = join(root, file);
    let stat;
    try { stat = lstatSync(source); }
    catch (error) { if (error.code === "ENOENT" || error.code === "ENOTDIR") continue; throw error; }
    // A cached ordinary file may now be a directory. Its nonignored
    // descendants are enumerated separately; do not admit gitlinks or symlinks.
    if (stat.isDirectory() && realpathSync(source) === source &&
        gitPaths(root, ["--stage", "--", ":(literal)" + file]).some(entry =>
          /^100(?:644|755) [0-9a-f]+ 0\t/u.test(entry) && entry.slice(entry.indexOf("\t") + 1) === file)) continue;
    if (!stat.isFile() || realpathSync(source) !== source) throw new Error("Package isolation requires ordinary source files; use a separate clean worktree.");
    const target = join(destination, file);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(source, target);
    chmodSync(target, stat.mode & 0o777);
  }
  symlinkSync(join(root, "node_modules"), join(destination, "node_modules"), "dir");
}

function pending(scope) { return join(scope, ".package-command-pending"); }

// A failed synchronous command may leave a compiler or npm descendant alive.
// Keep only this unique writable scope on uncertainty; never reclaim another
// scope or remove the linked dependency target. No extra process supervisor.
export function packageCommand(scope, args, options) {
  const marker = pending(scope);
  writeFileSync(marker, "", { flag: "wx" });
  try {
    const output = execFileSync("npm", args, options);
    rmSync(marker);
    return output;
  } catch (error) {
    console.error("Package command failed; private fixture retained at " + scope);
    throw error;
  }
}

export function removePackageScope(scope) {
  if (existsSync(pending(scope))) return;
  rmSync(scope, { recursive: true, force: true });
}

export function packIsolated(root, scope, cache, output, timeout) {
  const stage = join(scope, "package-source");
  stagePackage(root, stage);
  return JSON.parse(packageCommand(scope, [
    "pack", "--json", "--offline", "--cache", cache, "--pack-destination", output,
  ], { cwd: stage, encoding: "utf8", timeout }))[0];
}

// Do not permit npm lifecycle scripts to write through the linked dependency
// boundary. Installed runtime dependencies must already be publishable.
export function assertDependencyPackReadOnly(manifest) {
  for (const name of ["prepack", "prepare", "postpack"]) {
    if (manifest.scripts?.[name]) throw new Error("Installed dependency has a package lifecycle script: " + manifest.name + " (" + name + ")");
  }
}
