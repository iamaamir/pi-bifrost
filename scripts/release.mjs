#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readManifests, readRegularFileSnapshot } from "./release-manifests.mjs";
import { prepareFiles } from "./release-prepare.mjs";
import { validateTarball } from "./release-tarball.mjs";
import { fileURLToPath } from "node:url";

const ROOT = join(fileURLToPath(import.meta.url), "..", "..");
const VERSION_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const MAX_TARBALL_BYTES = 100 * 1024 * 1024;
const MAX_OUTPUT_BYTES = 1024 * 1024;
const EXPECTED_REPOSITORY = "iamaamir/pi-bifrost";
const REGISTRY = "https://registry.npmjs.org/";

class UnsettledCommandError extends Error {}

function command(bin, argv, { quiet = false, allowFailure = false, cwd = ROOT, timeout = 30_000 } = {}) {
  const result = spawnSync(bin, argv, { cwd, encoding: "utf8", timeout, killSignal: "SIGKILL", maxBuffer: MAX_OUTPUT_BYTES, stdio: quiet ? ["ignore", "pipe", "pipe"] : "inherit" });
  if (result.error?.code === "ETIMEDOUT") throw new UnsettledCommandError(`${bin} command timed out after ${timeout}ms; outcome may be uncertain`);
  if (result.error?.code === "ENOBUFS" || result.signal) throw new UnsettledCommandError(`${bin} exceeded a command bound or was interrupted; outcome may be uncertain`);
  if (result.error) throw new Error(`${bin} command could not run`);
  if (!allowFailure && result.status !== 0) throw new Error(`${bin} command failed${result.signal ? ` (${result.signal})` : ""}`);
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

function git(...args) { return command("git", args, { quiet: true }).stdout.trim(); }

export function parseVersion(raw) {
  const match = typeof raw === "string" && raw.match(VERSION_PATTERN);
  if (!match) throw new Error(`Invalid version "${raw}", expected X.Y.Z`);
  // Version arithmetic and ordering use Number; reject components that cannot be represented exactly.
  const components = match.slice(1).map(Number);
  if (components.some((component) => !Number.isSafeInteger(component))) throw new Error(`Invalid version "${raw}", components must be safe integers`);
  return { major: components[0], minor: components[1], patch: components[2] };
}

export function bumpVersion(current, bumpType) {
  const { major, minor, patch } = parseVersion(current);
  switch (bumpType) {
    case "patch": return checkedVersion(major, minor, patch + 1);
    case "minor": return checkedVersion(major, minor + 1, 0);
    case "major": return checkedVersion(major + 1, 0, 0);
    default: throw new Error(`Unknown bump type "${bumpType}", use patch | minor | major`);
  }
}

function checkedVersion(major, minor, patch) {
  const version = `${major}.${minor}.${patch}`;
  parseVersion(version);
  return version;
}

function compareVersions(a, b) {
  const left = parseVersion(a);
  const right = parseVersion(b);
  for (const key of ["major", "minor", "patch"]) if (left[key] !== right[key]) return left[key] < right[key] ? -1 : 1;
  return 0;
}

// Parse structure separately: JSON.parse alone accepts duplicate keys and loses version-token positions.

function ensureClean() { if (git("status", "--porcelain", "--untracked-files=all")) throw new Error("working tree is not clean"); }

function ensureVersionNotPublished(name, version) {
  const result = command("npm", ["view", `${name}@${version}`, "version", "--json", "--registry", REGISTRY], { quiet: true, allowFailure: true, timeout: 60_000 });
  if (result.status === 0) throw new Error(`registry already has ${name}@${version}`);
  if (/\bE404\b|No match found for version|404 Not Found/i.test(`${result.stdout}\n${result.stderr}`)) return;
  throw new Error("registry version check failed; refusing release");
}

function canonicalRemote(value) {
  const ssh = /^(?:ssh:\/\/git@github\.com\/|git@github\.com:)([^?#]+?)(?:\.git)?$/.exec(value);
  const https = /^https:\/\/github\.com\/([^?#]+?)(?:\.git)?\/?$/.exec(value);
  const path = ssh?.[1] ?? https?.[1];
  if (!path || path.toLowerCase() !== EXPECTED_REPOSITORY) throw new Error("origin URL must resolve to canonical GitHub repository iamaamir/pi-bifrost");
  return EXPECTED_REPOSITORY;
}

function verifyOrigin() {
  const fetch = command("git", ["remote", "get-url", "--all", "origin"], { quiet: true }).stdout.trim().split("\n").filter(Boolean);
  const push = command("git", ["remote", "get-url", "--push", "--all", "origin"], { quiet: true }).stdout.trim().split("\n").filter(Boolean);
  if (fetch.length !== 1 || push.length !== 1 || canonicalRemote(fetch[0]) !== canonicalRemote(push[0])) throw new Error("origin fetch and push destinations must be the same verified repository");
}

function remoteMain() {
  const result = git("-c", "http.followRedirects=false", "ls-remote", "--heads", "origin", "refs/heads/main");
  const lines = result.split("\n").filter(Boolean);
  if (lines.length !== 1 || !/^[0-9a-f]{40,64}\s+refs\/heads\/main$/.test(lines[0])) throw new Error("could not verify live origin/main tip");
  return lines[0].split(/\s+/)[0];
}

function verifyMain(expectedVersion) {
  ensureClean(); verifyOrigin();
  if (git("branch", "--show-current") !== "main") throw new Error("finalization requires local main branch");
  const head = git("rev-parse", "HEAD");
  if (remoteMain() !== head) throw new Error("local main is not exact live origin/main tip");
  const { pkg } = readManifests(ROOT, parseVersion);
  if (pkg.version !== expectedVersion) throw new Error(`main package version must already be ${expectedVersion}`);
  return head;
}

function tagExists(tag) {
  const local = command("git", ["show-ref", "--verify", "--quiet", `refs/tags/${tag}`], { quiet: true, allowFailure: true });
  if (local.status === 0) return true;
  if (local.status !== 1) throw new Error("could not check local tag");
  const remote = command("git", ["-c", "http.followRedirects=false", "ls-remote", "--tags", "origin", `refs/tags/${tag}`, `refs/tags/${tag}^{}`], { quiet: true, allowFailure: true });
  if (remote.status !== 0) throw new Error("could not check remote tag");
  return Boolean(remote.stdout.trim());
}

function packMetadata(stdout, name, version) {
  let data;
  try { data = JSON.parse(stdout); } catch { throw new Error("npm pack returned invalid metadata"); }
  const keys = Object.keys(data ?? {});
  const entry = keys.length === 1 && (Array.isArray(data) ? data[0] : keys[0] === name ? data[name] : undefined);
  if (!entry || entry.name !== name || entry.version !== version || typeof entry.filename !== "string" || !/^[^/\\]+\.tgz$/u.test(entry.filename)) throw new Error("packed artifact identity does not match selected package/version");
  return entry;
}

function artifactDigest(bytes) {
  return `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
}

function pack(version, name) {
  const directory = mkdtempSync(join(tmpdir(), "bifrost-release-"));
  try {
    const result = command("npm", ["pack", "--json", "--pack-destination", directory, "--registry", REGISTRY, "--foreground-scripts=false"], { quiet: true, timeout: 120_000 });
    const { filename, integrity } = packMetadata(result.stdout, name, version);
    const path = join(directory, filename);
    const { bytes, identity } = readRegularFileSnapshot(path, { maxBytes: MAX_TARBALL_BYTES });
    if (integrity !== artifactDigest(bytes)) throw new Error("packed artifact digest does not match npm metadata");
    validateTarball(bytes, name, version);
    return { path, directory, identity, integrity };
  } catch (error) {
    if (error instanceof UnsettledCommandError) throw new Error(`${error.message}; no tag or publish attempted; inspect pack directory ${directory} after children settle`);
    rmSync(directory, { recursive: true, force: true });
    throw error;
  }
}


function readArgument(options, arg, value) {
  switch (arg) {
    case "--prepare": case "--finalize":
      if (options.phase) throw new Error("choose exactly one phase");
      options.phase = arg.slice(2); return;
    case "--patch": case "--minor": case "--major":
      if (options.bump) throw new Error("choose one version bump");
      options.bump = arg.slice(2); return;
    case "--version":
      if (!value || !VERSION_PATTERN.test(value)) throw new Error("--version requires X.Y.Z");
      options.version = value; return;
    case "--dry-run": options.dryRun = true; return;
    case "--publish": options.publish = true; return;
    case "--help": case "-h": options.help = true; return;
    default: throw new Error(`unknown argument: ${arg}`);
  }
}

function parseArgs(argv) {
  const options = { dryRun: false, publish: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--version") readArgument(options, arg, argv[++i]);
    else readArgument(options, arg);
  }
  if (options.help) return options;
  if (!options.phase || (options.phase === "prepare" && (options.publish || (!!options.bump === !!options.version))) || (options.phase === "finalize" && (!options.version || options.bump))) throw new Error("Invalid release phase options. Run with --help for usage.");
  if (options.version) parseVersion(options.version);
  return options;
}

function prepareRelease({ bump, version, dryRun }) {
  ensureClean(); const manifests = readManifests(ROOT, parseVersion); const target = version ?? bumpVersion(manifests.pkg.version, bump);
  if (compareVersions(target, manifests.pkg.version) <= 0) throw new Error("prepared version must be greater than current version");
  if (dryRun) { console.log(`[release] dry-run: would update package.json and package-lock.json to ${target}; no files changed`); return; }
  prepareFiles(manifests, target); console.log(`[release] prepared ${target}; review and commit versions/changelog explicitly`);
}

function assertReleaseHead(version, initialHead) {
  if (verifyMain(version) !== initialHead) throw new Error("verified main revision changed");
}

function pushReleaseTag(version, initialHead, artifact) {
  try { assertReleaseHead(version, initialHead); }
  catch (error) {
    rmSync(artifact.directory, { recursive: true, force: true });
    throw new Error(`stopped before tag creation; private artifact removed: ${error.message}`);
  }
  const ref = `refs/tags/v${version}`;
  try { command("git", ["tag", "-a", `v${version}`, initialHead, "-m", `Release v${version}`]); }
  catch { rmSync(artifact.directory, { recursive: true, force: true }); throw new Error(`local tag creation outcome uncertain; inspect local v${version} before retry; no push or publish attempted; private artifact removed`); }
  let object;
  try {
    object = git("rev-parse", "--verify", `${ref}^{tag}`);
    if (git("rev-parse", "--verify", `${object}^{commit}`) !== initialHead) throw new Error("local tag does not identify verified revision");
    assertReleaseHead(version, initialHead);
  } catch (error) { throw new Error(`local tag created; no push or publish attempted; artifact retained at ${artifact.path}; reconcile manually: ${error.message}`); }
  try { command("git", ["-c", "http.followRedirects=false", "push", "origin", `${object}:${ref}`]); }
  catch { throw new Error(`tag push outcome uncertain; inspect origin tag v${version} and reconcile manually; no retry attempted; artifact retained at ${artifact.path}; main movement interval is non-atomic`); }
}

function publishArtifact(version, pkg, artifact, initialHead) {
  try {
    assertReleaseHead(version, initialHead);
    const { bytes } = readRegularFileSnapshot(artifact.path, { identity: artifact.identity, maxBytes: MAX_TARBALL_BYTES });
    if (artifactDigest(bytes) !== artifact.integrity) throw new Error("packed artifact changed since validation");
  } catch (error) { throw new Error(`tag pushed; no publish attempted; inspect retained artifact at ${artifact.path} and reconcile manually: ${error.message}`); }
  try { command("npm", ["publish", artifact.path, "--registry", REGISTRY], { timeout: 120_000 }); }
  catch { throw new Error(`tag pushed; publish outcome uncertain; inspect registry ${pkg.name}@${version} before any retry; artifact retained at ${artifact.path}; main movement interval is non-atomic`); }
}

function finalizeRelease({ version, dryRun, publish }) {
  const initialHead = verifyMain(version); const { pkg } = readManifests(ROOT, parseVersion);
  if (tagExists(`v${version}`)) throw new Error(`tag v${version} already exists`);
  if (publish) ensureVersionNotPublished(pkg.name, version);
  if (dryRun) { console.log(`[release] dry-run: live origin/main=${initialHead}; checks passed; no pack, files, tags, pushes, or publishes; main movement after final check remains an unavoidable non-atomic race`); return; }
  const artifact = pack(version, pkg.name);
  pushReleaseTag(version, initialHead, artifact);
  if (publish) publishArtifact(version, pkg, artifact, initialHead);
  rmSync(artifact.directory, { recursive: true, force: true });
  console.log(publish
    ? `[release] tagged and published ${pkg.name}@${version}; exact-main checks cannot eliminate concurrent main movement between check and effect`
    : `[release] Created and pushed tag v${version}. No package was published.\n[release] To publish after tagging, ask the repository owner for instructions. Do not rerun --finalize.\n[release] Remote main can still change after the final check.`);
}

async function main(argv = process.argv.slice(2)) {
  const options = parseArgs(argv);
  if (options.help) {
    console.log([
      "Usage:",
      "  npm run release -- --prepare (--patch|--minor|--major|--version X.Y.Z) [--dry-run]",
      "  npm run release -- --finalize --version X.Y.Z [--publish] [--dry-run]",
      "",
      "Prepare updates package.json and package-lock.json locally. Commit and merge the version into main before finalizing.",
      "Finalize requires local main to match remote main at that version. It creates and pushes the tag even without --publish.",
      "If you want to publish, add --publish to the same finalize command. A later finalize refuses an existing tag.",
      "Dry run shows or verifies the plan. It does not write manifests, pack, tag, push, or publish.",
    ].join("\n"));
  } else if (options.phase === "prepare") prepareRelease(options);
  else finalizeRelease(options);
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  main().catch((err) => { console.error(`[release] ${err.message}`); process.exitCode = 1; });
}
