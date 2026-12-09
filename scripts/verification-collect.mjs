#!/usr/bin/env node
import { createHash } from "node:crypto";
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { sanitize, sanitizeJsonEvent } from "./acceptance.mjs";
import { digestOf, MAX_CASE_BYTES, MAX_CASE_FILES, planFromEnvironment, reportedFile, collectScope } from "./verification-plan.mjs";
import { git, sourceHash, workingTreeClean } from "./verify-release.mjs";

const MAX_RECEIPT_BYTES = 1024 * 1024;
const MAX_EVENT_LINES = 20_000;
const MAX_EVENT_BYTES = 16 * 1024 * 1024;
const LANE_ARTIFACT = /^(?:head|merge)-receipt-(.+)$/u;

function parseArgs(argv) {
  const values = { outcomes: "{}" };
  const flags = { "--scope": "scope", "--receipts": "receipts", "--out": "out", "--outcomes": "outcomes" };
  for (let index = 0; index < argv.length; index += 1) {
    const key = flags[argv[index]];
    if (!key) throw new Error(`Unknown collector flag: ${argv[index]}`);
    const value = argv[++index];
    if (!value || (value.startsWith("--") && key !== "outcomes")) throw new Error(`${argv[index - 1]} requires a value`);
    values[key] = value;
  }
  if (!values.scope || !values.receipts || !values.out) throw new Error("verification-collect requires --scope, --receipts and --out");
  return values;
}

function receiptFiles(dir) {
  // A missing receipts root (every lookup failed) is an empty inventory,
  // recorded as missing lanes below rather than an unhandled throw.
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.startsWith("receipt-") && entry.name.endsWith(".json"))
    .map((entry) => join(entry.parentPath ?? entry.path, entry.name));
}

/** The artifact directory name is the lane identity; it is not read from the receipt. */
function artifactLane(dir, path) {
  return relative(dir, path).split(/[\\/]/u).map((part) => LANE_ARTIFACT.exec(part)?.[1]).find(Boolean) ?? null;
}

function parseEventLines(text) {
  return text.split("\n").filter((line) => line.trim() !== "").map((line) => JSON.parse(line));
}

function fileDigest(path, maxBytes = Infinity) {
  const stats = lstatSync(path);
  if (!stats.isFile()) throw new Error("artifact is not a regular file");
  if (stats.size > maxBytes) throw new Error("artifact exceeds its size bound");
  const bytes = readFileSync(path);
  if (bytes.length > maxBytes) throw new Error("artifact exceeds its size bound");
  return createHash("sha256").update(bytes).digest("hex");
}

/** Parse the lane's event artifact and prove it matches the receipt digest. */
function readEventInventory({ receipt, dir }) {
  const events = receipt.events ?? {};
  if (typeof events.file !== "string" || basename(events.file) !== events.file) throw new Error("event inventory path is not a plain file name");
  const path = join(dir, events.file);
  if (statSync(path).size > MAX_EVENT_BYTES) throw new Error("event inventory exceeds its size bound");
  const text = readFileSync(path, "utf8");
  const parsed = parseEventLines(text);
  if (parsed.length > MAX_EVENT_LINES) throw new Error("event inventory exceeds its line bound");
  if (parsed.length !== events.count) throw new Error(`event inventory count ${parsed.length} does not match the receipt`);
  if (digestOf(parsed) !== events.digest) throw new Error("event inventory digest does not match the receipt");
  return parsed;
}

function validateGateRecords(gates) {
  if (!Array.isArray(gates)) throw new Error("receipt has invalid gates inventory");
  if (gates.some((gate) => !gate || typeof gate !== "object" || Array.isArray(gate))) throw new Error("receipt has invalid gate records");
}

function validateReceiptShape(receipt, lane) {
  if (!receipt || typeof receipt !== "object" || Array.isArray(receipt) || typeof receipt.lane !== "string") throw new Error("receipt has no lane identity");
  if (receipt.lane !== lane) throw new Error(`receipt lane ${receipt.lane} does not match artifact ${lane}`);
  validateGateRecords(receipt.gates);
  if (receipt.cases !== undefined && !Array.isArray(receipt.cases)) throw new Error("receipt has invalid cases inventory");
  if (receipt.captures !== undefined && !Array.isArray(receipt.captures)) throw new Error("receipt has invalid captures inventory");
}

function readOneReceipt(dir, path, lanes) {
  const lane = artifactLane(dir, path);
  if (!lane) throw new Error("receipt is not inside a lane artifact directory");
  if (lanes.has(lane)) throw new Error(`duplicate lane artifact ${lane}`);
  if (statSync(path).size > MAX_RECEIPT_BYTES) throw new Error("receipt exceeds its size bound");
  const receipt = JSON.parse(readFileSync(path, "utf8"));
  validateReceiptShape(receipt, lane);
  lanes.add(lane);
  const testEvents = readEventInventory({ receipt, dir: dirname(path) });
  return { receipt, lane, digest: digestOf(receipt), testEvents, path };
}

function readReceipts(dir) {
  const files = receiptFiles(dir);
  if (files.length === 0) return { receipts: [], errors: [`no receipts were found in ${dir}`] };
  const receipts = [];
  const errors = [];
  const lanes = new Set();
  for (const path of files.sort()) {
    try { receipts.push(readOneReceipt(dir, path, lanes)); }
    catch (error) {
      errors.push(`${basename(dirname(path))}/${basename(path)} is unreadable: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return { receipts, errors };
}

async function githubJson(path) {
  const token = process.env.GITHUB_TOKEN;
  if (!token) throw new Error("GitHub producer verification requires GITHUB_TOKEN");
  const apiBase = (process.env.GITHUB_API_URL ?? "https://api.github.com").replace(/\/$/u, "");
  const response = await fetch(`${apiBase}${path}`, { headers: { accept: "application/vnd.github+json", authorization: `Bearer ${token}`, "x-github-api-version": "2022-11-28" } });
  if (!response.ok) throw new Error(`GitHub producer verification API failed (${response.status})`);
  return response.json();
}

async function githubPages(path, key) {
  const results = [];
  for (let page = 1; page <= 10; page += 1) {
    const payload = await githubJson(`${path}?per_page=100&page=${page}`);
    const rows = payload[key] ?? [];
    results.push(...rows);
    if (rows.length < 100 || results.length >= (payload.total_count ?? results.length)) return results;
  }
  throw new Error("GitHub producer verification exceeded its pagination bound");
}

function createdDuringJob(artifact, job) {
  const created = Date.parse(artifact.created_at);
  const started = Date.parse(job.started_at);
  const ended = Date.parse(job.completed_at);
  if (!Number.isFinite(created) || !Number.isFinite(started)) return false;
  return created + 1_000 >= started && (!Number.isFinite(ended) || created - 1_000 <= ended);
}

function artifactForJob(artifacts, name, job, runId, repository) {
  const matching = artifacts.filter((artifact) => artifact.name === name
    && !artifact.expired
    && String(artifact.workflow_run?.id ?? "") === runId);
  const current = matching.filter((artifact) => createdDuringJob(artifact, job));
  if (current.length !== 1) throw new Error(`expected one current-attempt artifact ${name}; found ${current.length}`);
  const artifact = current[0];
  const id = String(artifact.id);
  const server = process.env.GITHUB_SERVER_URL ?? "https://github.com";
  return {
    artifactId: id,
    artifactName: name,
    artifactDigest: artifact.digest ?? null,
    artifactUrl: `${server}/${repository}/actions/runs/${runId}/artifacts/${id}`,
    artifactCreatedAt: artifact.created_at ?? null,
  };
}

export async function findAttemptArtifact(artifactName, jobName) {
  const runId = process.env.GITHUB_RUN_ID;
  const runAttempt = process.env.GITHUB_RUN_ATTEMPT;
  const repository = process.env.GITHUB_REPOSITORY;
  if (!runId || !runAttempt || !repository) throw new Error("artifact selection requires GitHub run, attempt, and repository identity");
  const repoPath = repository.split("/").map(encodeURIComponent).join("/");
  const [jobs, artifacts] = await Promise.all([
    githubPages(`/repos/${repoPath}/actions/runs/${runId}/attempts/${runAttempt}/jobs`, "jobs"),
    githubPages(`/repos/${repoPath}/actions/runs/${runId}/artifacts`, "artifacts"),
  ]);
  const matchingJobs = jobs.filter((job) => job.name === jobName
    && String(job.run_id) === runId
    && String(job.run_attempt ?? runAttempt) === runAttempt);
  if (matchingJobs.length !== 1) throw new Error(`expected one current-attempt producer job ${jobName}; found ${matchingJobs.length}`);
  return artifactForJob(artifacts, artifactName, matchingJobs[0], runId, repository).artifactId;
}

export async function actionsProducerEvidence(plan) {
  const runId = plan.runId;
  const runAttempt = plan.runAttempt;
  const repository = plan.repository;
  const repoPath = repository.split("/").map(encodeURIComponent).join("/");
  const [jobs, artifacts] = await Promise.all([
    githubPages(`/repos/${repoPath}/actions/runs/${runId}/attempts/${runAttempt}/jobs`, "jobs"),
    githubPages(`/repos/${repoPath}/actions/runs/${runId}/artifacts`, "artifacts"),
  ]);
  const evidence = {};
  for (const lane of plan.lanes) {
    const jobName = `${lane.job} (${lane.id})`;
    const matchingJobs = jobs.filter((job) => job.name === jobName
      && String(job.run_id) === runId
      && String(job.run_attempt ?? runAttempt) === runAttempt);
    if (matchingJobs.length !== 1) throw new Error(`expected one current-attempt producer job ${jobName}; found ${matchingJobs.length}`);
    const job = matchingJobs[0];
    evidence[lane.id] = {
      runId, runAttempt, job: lane.job, jobName, jobId: String(job.id), jobOutcome: job.conclusion ?? job.status ?? "missing",
      ...artifactForJob(artifacts, `${plan.scope}-receipt-${lane.id}`, job, runId, repository),
    };
  }
  return evidence;
}

function parseOutcomes(raw) {
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
    return { outcomes: parsed, error: null };
  } catch (error) {
    return { outcomes: {}, error: `job outcomes are invalid: ${error instanceof Error ? error.message : String(error)}` };
  }
}

function markRejected(manifest, allErrors) {
  if (allErrors.length === 0) return;
  manifest.error = allErrors.join("; ");
  manifest.exitCode = 1;
  if (manifest.proposedMerge) manifest.proposedMerge.status = "failed";
}

/** Every file a receipt declares must exist beside it with the declared digest. */
function plainName(name) {
  return typeof name === "string" && name.length > 0 && !name.includes("..") && !name.startsWith("/") && !name.includes("\\") && !isAbsolute(name);
}

function realContainedFile(dir, name) {
  const realBase = realpathSync(dir);
  const realFile = realpathSync(join(dir, name));
  return realFile.startsWith(`${realBase}${sep}`);
}

function declaredFileErrors(dir, field, entry, lane) {
  const path = join(dir, entry.name);
  if (!existsSync(path)) return { terminal: true, errors: [`${lane}: declared ${field} file is missing: ${entry.name}`] };
  try {
    const stats = lstatSync(path);
    if (!stats.isFile()) return { terminal: true, errors: [`${lane}: declared ${field} file is not a regular file: ${entry.name}`] };
    if (stats.size > MAX_CASE_BYTES) return { terminal: true, errors: [`${lane}: declared ${field} file exceeds its size bound: ${entry.name}`] };
    if (!realContainedFile(dir, entry.name)) return { terminal: true, errors: [`${lane}: declared ${field} file escapes its artifact directory: ${entry.name}`] };
    const digestMismatch = fileDigest(path, MAX_CASE_BYTES) !== entry.digest;
    return { terminal: false, errors: digestMismatch ? [`${lane}: declared ${field} digest does not match: ${entry.name}`] : [] };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { terminal: false, errors: [`${lane}: declared ${field} file is unreadable: ${entry.name}: ${reason}`] };
  }
}

function declaredEntryErrors({ dir, field, entry, seen, lane }) {
  if (!entry || typeof entry !== "object" || !plainName(entry.name)) return [`${lane}: ${field} entry is not a plain relative path`];
  if (seen.has(entry.name)) return [`${field} ${entry.name} is claimed by more than one producer`];
  seen.add(entry.name);
  const file = declaredFileErrors(dir, field, entry, lane);
  if (file.terminal) return file.errors;
  return [...file.errors];
}

function inventoryValidation(receipts, field, dirFor) {
  const boundErrors = inventoryBoundErrors(receipts, field, dirFor);
  const clear = () => receipts.map(({ receipt, ...rest }) => ({ ...rest, receipt: { ...receipt, [field]: [] } }));
  if (boundErrors.length) return { errors: boundErrors, receipts: clear() };
  const errors = [];
  const seen = new Set();
  const validatedByLane = new Map(receipts.map(({ lane }) => [lane, []]));
  for (const { receipt, lane } of receipts) {
    const dir = join(dirFor(lane), field);
    for (const entry of receipt[field] ?? []) {
      const entryErrors = declaredEntryErrors({ dir, field, entry, seen, lane });
      if (entryErrors.length === 0) validatedByLane.get(lane).push(entry);
      errors.push(...entryErrors);
    }
  }
  const filteredReceipts = receipts.map(({ receipt, lane, ...rest }) => ({
    ...rest,
    lane,
    receipt: { ...receipt, [field]: validatedByLane.get(lane) ?? [] },
  }));
  return { errors, receipts: filteredReceipts };
}

function pathExists(path) {
  try { lstatSync(path); return true; }
  catch { return false; }
}

function verifyTransferSource({ sourceDir, source, entry, lane, field }) {
  if (!realContainedFile(sourceDir, entry.name)) throw new Error(`${lane}: source ${field} escapes its artifact directory: ${entry.name}`);
  if (fileDigest(source, MAX_CASE_BYTES) !== entry.digest) throw new Error(`${lane}: source ${field} digest changed before copy: ${entry.name}`);
}

function verifyTransferDestination({ destination, realTarget, lane, field, name }) {
  const realDestinationDir = realpathSync(dirname(destination));
  const contained = realDestinationDir === realTarget || realDestinationDir.startsWith(`${realTarget}${sep}`);
  if (!contained) throw new Error(`${lane}: destination ${field} escapes its artifact directory: ${name}`);
}

function cleanFailedTransfer(error, destination) {
  if (error?.code !== "ERR_FS_CP_EEXIST" && pathExists(destination)) rmSync(destination, { force: true });
}

function transferEntry({ entry, lane, sourceDir, destination, field, realTarget }) {
  const source = join(sourceDir, entry.name);
  mkdirSync(dirname(destination), { recursive: true });
  if (pathExists(destination)) throw new Error(`${lane}: refusing to overwrite ${field} destination: ${entry.name}`);
  try {
    verifyTransferSource({ sourceDir, source, entry, lane, field });
    verifyTransferDestination({ destination, realTarget, lane, field, name: entry.name });
    cpSync(source, destination, { dereference: false, force: false, errorOnExist: true });
    if (fileDigest(destination, MAX_CASE_BYTES) !== entry.digest) throw new Error(`${lane}: transferred ${field} digest does not match: ${entry.name}`);
    return { name: entry.name, digest: entry.digest, size: lstatSync(destination).size };
  } catch (error) {
    cleanFailedTransfer(error, destination);
    throw error;
  }
}

/** Copy bounded declared inventories, refusing links and silent overwrites. */
function transferInventory({ receipts, laneDir, outDir, field }) {
  const target = join(outDir, field);
  mkdirSync(target, { recursive: true });
  const realTarget = realpathSync(target);
  const transferred = [];
  for (const { receipt, lane } of receipts) {
    const sourceDir = join(laneDir(lane), field);
    for (const entry of receipt[field] ?? []) {
      transferred.push(transferEntry({ entry, lane, sourceDir, destination: join(target, entry.name), field, realTarget }));
    }
  }
  return transferred;
}

function inventoryEntrySize(entry, dir, lane, subject) {
  const result = { size: 0, errors: [] };
  if (!entry || typeof entry !== "object" || !plainName(entry.name)) return result;
  try {
    const stats = lstatSync(join(dir, entry.name));
    if (!stats.isFile()) return result;
    result.size = stats.size;
    if (stats.size > MAX_CASE_BYTES) result.errors.push(`${lane}: ${subject} file exceeds its size bound: ${entry.name}`);
  } catch { /* declaredFileErrors reports missing and unreadable files. */ }
  return result;
}

function scanInventory(receipts, field, dirFor, subject) {
  let files = 0;
  let bytes = 0;
  const errors = [];
  for (const { receipt, lane } of receipts) {
    const entries = receipt?.[field] === undefined ? [] : receipt[field];
    if (!Array.isArray(entries)) return { files: 0, bytes: 0, errors: [`${lane}: ${field} inventory is not an array`] };
    files += entries.length;
    for (const entry of entries) {
      const scanned = inventoryEntrySize(entry, join(dirFor(lane), field), lane, subject);
      bytes += scanned.size;
      errors.push(...scanned.errors);
    }
  }
  return { files, bytes, errors };
}

export function inventoryBoundErrors(receipts, field, dirFor) {
  const subject = field === "cases" ? "case artifact inventory" : "capture artifact inventory";
  const scanned = scanInventory(receipts, field, dirFor, subject);
  const errors = [...scanned.errors];
  if (scanned.files > MAX_CASE_FILES) errors.push(`${subject} exceeds its file bound`);
  if (scanned.bytes > MAX_CASE_BYTES) errors.push(`${subject} exceeds its size bound`);
  return errors;
}

/** Network evidence goes where acceptance reads it, per gate. */
function appendNetworkEvidence(outDir, lane, gate) {
  if (typeof gate?.networkViolations !== "string" || gate.networkViolations.length === 0) return;
  const script = typeof gate.script === "string" && gate.script ? gate.script : "unknown";
  const slug = script.replace(/[^a-z0-9-]/gi, "-");
  const target = join(outDir, "gates", slug, "network-violations.log");
  mkdirSync(dirname(target), { recursive: true });
  const previous = existsSync(target) ? readFileSync(target, "utf8") : "";
  writeFileSync(target, sanitize(`${previous}===== lane ${lane} =====\n${gate.networkViolations}\n`));
}

function writeNetworkEvidence({ outDir, receipts }) {
  for (const { receipt, lane } of receipts) {
    for (const gate of receipt.gates ?? []) {
      appendNetworkEvidence(outDir, lane, gate);
    }
  }
}

function writeEvidence({ root, outDir, evidence }) {
  mkdirSync(join(outDir, "gates"), { recursive: true });
  for (const log of evidence.logs) writeFileSync(join(root, log.logPath), sanitize(log.text));
  const normalized = evidence.testEvents.map((event) => sanitizeJsonEvent({ ...(event && typeof event === "object" && !Array.isArray(event) ? event : {}), file: reportedFile(event?.file, root) }));
  const lines = normalized.map((event) => JSON.stringify(event));
  const serialized = `${lines.join("\n")}\n`;
  const errors = [];
  if (normalized.length > MAX_EVENT_LINES) errors.push("combined Node test-event inventory exceeds its line bound");
  if (Buffer.byteLength(serialized) > MAX_EVENT_BYTES) errors.push("combined Node test-event inventory exceeds its size bound");
  // On overflow publish an empty bounded inventory (digest matches below);
  // the full payload must not reach consumers beside a rejected manifest.
  const persistedEvents = errors.length ? [] : normalized;
  const persistedLines = persistedEvents.map((event) => JSON.stringify(event));
  writeFileSync(join(outDir, "gates", "node-test-events.jsonl"), `${persistedLines.join("\n")}\n`);
  return { events: persistedEvents, errors };
}

function hasMergeCheckoutParents(parents, baseSha, headSha) {
  return parents.length === 2 && parents[0] === baseSha && parents[1] === headSha;
}

function checkoutParentErrors(plan, parents) {
  if (plan.scope !== "merge") return [];
  return hasMergeCheckoutParents(parents, plan.baseSha, plan.headSha) ? [] : ["actual checkout parents do not match event base and head"];
}

function checkoutRunIdentityErrors(plan) {
  const errors = [];
  if (process.env.GITHUB_REPOSITORY && plan.repository !== process.env.GITHUB_REPOSITORY) errors.push("plan repository does not match the checkout repository");
  if (process.env.GITHUB_EVENT_NAME && plan.event !== process.env.GITHUB_EVENT_NAME) errors.push("plan event name does not match this run");
  return errors;
}

function checkoutObservationErrors(plan, observed) {
  const errors = [];
  const parents = Array.isArray(observed.parents) ? observed.parents : [];
  if (observed.checkoutSha !== plan.eventSha) errors.push("checkoutSha does not match planned eventSha");
  if (!Array.isArray(observed.parents)) errors.push("actual checkout parents are malformed");
  errors.push(...checkoutParentErrors(plan, parents), ...checkoutRunIdentityErrors(plan));
  return errors;
}

function observedState(root) {
  return {
    sourceHash: sourceHash(root),
    checkoutSha: git(root, ["rev-parse", "HEAD"]),
    parents: git(root, ["show", "-s", "--format=%P", "HEAD"]).split(" ").filter(Boolean),
    node: process.version,
    lockfile: fileDigest(join(root, "package-lock.json")),
    clean: workingTreeClean(root),
  };
}

/** Reporter paths may be absolute on another runner; match them to planned files. */
function observedEventFiles(testEvents, planned) {
  const observed = new Set();
  for (const event of testEvents) {
    if (typeof event?.file !== "string") continue;
    const file = event.file.replaceAll("\\", "/");
    const match = planned.find((entry) => file === entry || file.endsWith(`/${entry}`));
    observed.add(match ?? file);
  }
  return [...observed].sort();
}

function eventInventoryErrors(receipts) {
  const errors = [];
  for (const { receipt, lane, testEvents } of receipts) {
    const partition = (receipt.gates ?? []).find((gate) => Array.isArray(gate.observedFiles));
    if (!partition || !Array.isArray(partition.files)) continue;
    const observed = observedEventFiles(testEvents, partition.files);
    const expected = new Set(partition.observedFiles ?? []);
    if (observed.length !== expected.size || !observed.every((file) => expected.has(file))) {
      errors.push(`${lane}: observed test events do not match the receipt inventory`);
    }
  }
  return errors;
}

function copyArtifacts({ receipts, laneDir, outDir, manifest }) {
  const caseValidation = inventoryValidation(receipts, "cases", laneDir);
  const captureValidation = inventoryValidation(receipts, "captures", laneDir);
  try {
    const cases = transferInventory({ receipts: caseValidation.receipts, laneDir, outDir, field: "cases" });
    const captures = transferInventory({ receipts: captureValidation.receipts, laneDir, outDir, field: "captures" });
    if (cases.length > 0) {
      manifest.distributed.caseArtifacts = cases.length;
      manifest.distributed.caseArtifactsInventory = cases;
    }
    if (captures.length > 0) {
      manifest.distributed.captures = captures.length;
      manifest.distributed.capturesInventory = captures;
    }
    return [...caseValidation.errors, ...captureValidation.errors];
  } catch (error) {
    return [...caseValidation.errors, ...captureValidation.errors, error instanceof Error ? error.message : String(error)];
  }
}

async function readProducerMetadata(plan, required) {
  if (!required) return { evidence: {}, error: null };
  try { return { evidence: await actionsProducerEvidence(plan), error: null }; }
  catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { evidence: {}, error: `GitHub producer verification failed: ${reason}` };
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const receiptsRoot = resolve(options.receipts);
  const outDir = resolve(root, options.out);
  if (existsSync(join(outDir, "result.json"))) throw new Error(`refusing to reuse collected evidence directory: ${outDir}`);
  mkdirSync(outDir, { recursive: true });
  const plan = planFromEnvironment({ scope: options.scope, root });
  const { receipts, errors: receiptErrors } = readReceipts(receiptsRoot);
  const { outcomes, error: outcomeError } = parseOutcomes(options.outcomes);
  const laneDir = (lane) => dirname(receipts.find((candidate) => candidate.lane === lane).path);
  const producerEvidenceRequired = process.env.GITHUB_ACTIONS === "true";
  const producerMetadata = await readProducerMetadata(plan, producerEvidenceRequired);
  const observed = observedState(root);
  const { manifest, errors, evidence } = collectScope({
    plan,
    receipts,
    outcomes,
    observed,
    logPathFor: (gateId) => relative(root, join(outDir, "gates", `${gateId}.log`)),
    producerEvidence: producerMetadata.evidence,
    producerEvidenceRequired,
  });
  const allErrors = [...new Set([
    ...receiptErrors,
    ...(outcomeError ? [outcomeError] : []),
    ...(producerMetadata.error ? [producerMetadata.error] : []),
    ...checkoutObservationErrors(plan, observed),
    ...errors,
    ...eventInventoryErrors(receipts),
  ])];
  allErrors.push(...copyArtifacts({ receipts, laneDir, outDir, manifest }));
  const writtenEvents = writeEvidence({ root, outDir, evidence });
  allErrors.push(...writtenEvents.errors);
  const diagnostics = [...new Set(allErrors)];
  markRejected(manifest, diagnostics);
  manifest.distributed.collector.eventDigest = digestOf(writtenEvents.events);
  writeNetworkEvidence({ outDir, receipts });
  writeFileSync(join(outDir, "result.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  process.stdout.write(`[collector] ${plan.scope}: ${manifest.exitCode === 0 ? "validated" : "rejected"} ${receipts.length} receipt(s) against plan ${plan.digest.slice(0, 12)}\n`);
  if (manifest.exitCode !== 0) {
    process.stderr.write(`${diagnostics.length ? diagnostics.join("\n") : "Collected evidence failed validation."}\n`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { await main(); }
  catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 2;
  }
}
