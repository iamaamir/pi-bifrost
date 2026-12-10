/**
 * Architecture rules for Bifrost.
 *
 * These rules encode seams the repository already documents, not aspirational
 * layering:
 * - `AGENTS.md`: "Keep policy separate from host adaptation."
 * - `docs/adr/0014-cross-host-portability.md`: the adapter seam table.
 * - `docs/router-api.md`: the resolve-only `pi-bifrost/router` subpath does not
 *   select models, dispatch, read configuration files, or update session state.
 *
 * A rule only belongs here when the current tree passes it. `npm run check:arch`
 * is the enforcement point; `npm run check:arch:json` produces the raw graph.
 */
const HOST_ADAPTERS = "^(?:(index|commands|ux-status|result-viewer|probe)\\.ts$|modules/pi/commands/)";
const ADAPTER_OWNERS = "^(?:(index|commands)\\.ts$|modules/pi/tools/|modules/pi/commands/)";
// Capability production files join the shipped-root protections. The reserved
// `tests/` subtree stays a test location and never becomes production.
const PRODUCTION_ROOTS = "^(?:[^/]+|ui/[^/]+|modules/(?!.*(?:^|/)tests/).+)\\.ts$";
const REPOSITORY_TOOLING = "^(?:scripts|tests)/|^modules/[^/]+/tests/|^modules/[^/]+/.+/tests/";

/** @type {import('dependency-cruiser').IConfiguration} */
module.exports = {
  options: {
    // Keep type-only imports visible so the router rule can allow them while
    // still rejecting runtime imports of the host SDK.
    tsPreCompilationDeps: "specify",
    // Keep npm edges (the router rule needs them) but never traverse packages.
    doNotFollow: { path: "node_modules" },
    exclude: { path: ["^dist", "^coverage", "^screenshots", "^reports", "^evidence"] },
    // Resolve ESM-only packages the way Node does. `typebox` is the schema
    // builder the host's tool definitions use; it ships an exports map plus a
    // `module` field and no CommonJS `main`, which the default resolver misses.
    enhancedResolveOptions: {
      conditionNames: ["import", "require", "node", "default"],
      mainFields: ["module", "main"],
    },
    reporterOptions: {
      dot: { collapsePattern: "node_modules/(?:@[^/]+/[^/]+|[^/]+)" },
    },
  },
  forbidden: [
    {
      name: "diagnostics-core-independent",
      severity: "error",
      comment: "Generic report composition must not depend on domains or host adapters.",
      from: { path: "^modules/diagnostics/(?!tests/)" },
      to: { pathNot: "^modules/diagnostics/(?!tests/)" },
    },
    {
      name: "no-circular",
      severity: "error",
      comment:
        "Circular imports make module initialization order observable and hide policy coupling. Fix the seam instead of relaxing this rule.",
      from: {},
      to: { circular: true },
    },
    {
      name: "router-no-runtime-host-sdk",
      severity: "error",
      comment:
        "The packed pi-bifrost/router subpath is host-neutral. It may use Pi types (erased at build) but must not import the host SDK at runtime.",
      from: { path: "^router\\.ts$" },
      to: {
        path: "^node_modules/@earendil-works/",
        dependencyTypesNot: ["type-only"],
      },
    },
    {
      name: "router-no-host-adapters",
      severity: "error",
      comment:
        "The resolve-only API must not reach event wiring, commands, status UI, probe transport, or result rendering.",
      from: { path: "^router\\.ts$" },
      to: { path: `(?:${HOST_ADAPTERS}|^ui/|^modules/pi/)` },
    },
    {
      name: "host-ui-imports-only-from-adapter-entry",
      severity: "error",
      comment:
        "Status, result, probe, and command modules are Pi adapter layer. Only Pi adapter owners may import them; policy modules must not depend on host UI, including the shared host-ops adapter module that re-exports it.",
      from: { pathNot: ADAPTER_OWNERS },
      to: { path: HOST_ADAPTERS },
    },
    {
      name: "production-no-dev-dependency",
      severity: "error",
      comment:
        "Shipped root modules run inside Pi and must not import dev-only tooling (tests, mutation, coverage, fuzzing, repository scripts).",
      from: { path: PRODUCTION_ROOTS },
      to: { dependencyTypes: ["npm-dev"], dependencyTypesNot: ["npm-peer"] },
    },
    {
      name: "production-no-repository-tooling",
      severity: "error",
      comment: "Shipped modules must not depend on repository scripts, tests, or fixtures.",
      from: { path: PRODUCTION_ROOTS },
      to: { path: REPOSITORY_TOOLING },
    },
    {
      name: "economics-no-dimout",
      severity: "error",
      comment: "Economics owns feature-independent facts and contracts. Dimout may consume Economics, but Economics must not import Dimout, including types.",
      from: { path: "^modules/economics/" },
      to: { path: "^modules/dimout/" },
    },
    {
      name: "allowance-protocol-dependencies",
      severity: "error",
      comment: "Protocol dependency closure stays within protocols and the reported-fact type owner.",
      from: { path: "^modules/allowance-acquisition/protocols/" },
      to: { pathNot: "^(?:modules/allowance-acquisition/protocols/|modules/economics/publication\\.ts$)" },
    },
    {
      name: "allowance-protocol-no-runtime-economics",
      severity: "error",
      comment: "Only the erased reported-fact type import is allowed.",
      from: { path: "^modules/allowance-acquisition/protocols/" },
      to: { path: "^modules/economics/publication\\.ts$", dependencyTypesNot: ["type-only"] },
    },
    {
      name: "allowance-acquisition-host-only",
      severity: "error",
      comment: "Only the host entry and acquisition module may import acquisition production code.",
      from: { path: PRODUCTION_ROOTS, pathNot: "^(?:index\\.ts$|modules/allowance-acquisition/)" },
      to: { path: "^modules/allowance-acquisition/" },
    },
    {
      name: "no-unresolvable",
      severity: "error",
      comment: "Unresolvable imports break the packed extension or the router build.",
      from: {},
      to: { couldNotResolve: true },
    },

  ],
};
