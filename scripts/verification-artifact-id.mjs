#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { findAttemptArtifact } from "./verification-collect.mjs";

const [artifactName, jobName, output] = process.argv.slice(2);
if (!artifactName || !jobName) throw new Error("verification-artifact-id requires artifact name and producing job name");

const artifactId = await findAttemptArtifact(artifactName, jobName);
if (output) appendFileSync(output, `artifact-id=${artifactId}\n`, { mode: 0o600 });
else process.stdout.write(`${artifactId}\n`);
