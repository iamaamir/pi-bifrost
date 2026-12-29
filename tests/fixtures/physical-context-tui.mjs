import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai";
import bifrost from "../../index.ts";
import { ProviderCooldownStore } from "../../provider-cooldowns.ts";

const dir = process.env.BIFROST_PHYSICAL_TUI_SCRATCH;
const marker = name => join(dir, name);
const faux = fauxProvider({ provider: "faux", models: [{ id: "capable", reasoning: false }, { id: "other", reasoning: false }] });
faux.setResponses(Array.from({ length: 8 }, () => () => {
  appendFileSync(marker("generation"), "generation\n");
  return fauxAssistantMessage(fauxText("fixture response"));
}));
let holdAdmission = false;
let rejectAdmission = false;
let admissionCount = 0;
const claimTrial = ProviderCooldownStore.prototype.claimTrial;
ProviderCooldownStore.prototype.claimTrial = async function (...args) {
  if ((holdAdmission || rejectAdmission) && ++admissionCount === 2) {
    writeFileSync(marker("waiting-admission"), "waiting");
    for (let i = 0; i < 1000 && !existsSync(marker("release-admission")); i++) await delay(10);
    if (rejectAdmission) return { allowed: false };
  }
  return claimTrial.apply(this, args);
};
const originalFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  if (String(input) !== "https://api.typesafe.ai/v1/systemone") return originalFetch(input, init);
  const state = JSON.parse(init.body).state;
  const prompt = typeof state === "string" ? state : state.prompt;
  appendFileSync(marker("classifier"), `${prompt}\n`);
  appendFileSync(marker("states"), JSON.stringify(state) + "\n");
  if (prompt === "hold physical admission") { holdAdmission = true; admissionCount = 0; }
  if (prompt === "reject physical admission") { rejectAdmission = true; admissionCount = 0; }
  if (prompt === "hold physical classifier") {
    writeFileSync(marker("waiting"), "waiting");
    for (let i = 0; i < 1000 && !existsSync(marker("release")); i++) await delay(10);
  }
  const choice = prompt === "choose different model" || prompt === "strict no route" ? "quick" : "general";
  return Response.json({ model: "jev-1.13.0", answers: { tier: {
    type: "choice", choice, confidence: 1, probabilities: { general: choice === "general" ? 1 : 0, quick: choice === "quick" ? 1 : 0 },
  } } });
};

export default function (pi) {
  pi.registerProvider(faux.provider);
  const setModel = pi.setModel.bind(pi);
  pi.setModel = async model => {
    appendFileSync(marker("switch"), `${model.provider}/${model.id}\n`);
    return setModel(model);
  };
  pi.on("session_start", (_event, ctx) => {
    ctx.ui.onTerminalInput(data => {
      if (data === "d" && existsSync(marker("waiting")) && !existsSync(marker("release"))) {
        void ctx.ui.input("Fixture focused dialog").then(() => writeFileSync(marker("dialog-closed"), "closed"));
        return { consume: true };
      }
      if (data === "x") appendFileSync(marker("nonmatching"), "seen\n");
      if (data === "\u001b[27;1:3u") appendFileSync(marker("release-key"), "seen\n");
      if (data.startsWith("\u001b[200~")) appendFileSync(marker("paste"), "seen\n");
      if (data === "\u001b") {
        appendFileSync(marker("escape"), "escape\n");
        if (process.env.BIFROST_PHYSICAL_EARLY === "consume") return { consume: true };
        if (process.env.BIFROST_PHYSICAL_EARLY === "transform") return { data: "x" };
      }
      return undefined;
    });
    writeFileSync(marker("ready"), "ready");
  });
  return bifrost(pi);
}
