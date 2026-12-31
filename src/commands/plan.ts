/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import fs from "node:fs";
import path from "node:path";
import { Command } from "commander";
import {
  logCliError,
  logCliOutput,
  warnCli,
} from "../adapters/cli/output-scope.js";
import { gwrkHome } from "../adapters/config/paths.js";
import { createConfiguredRemoteClient } from "../adapters/http/index.js";
import { RemoteClientError } from "../adapters/http/remote-client.js";
import { createSqlitePlanStoreAdapter } from "../adapters/sqlite/index.js";
import { getDb } from "../db/index.js";
import { redactAuthText } from "../domain/auth-policy.js";
import { PlanStore } from "../engine/plan-store.js";
import { loadConfig } from "../utils/config.js";
import { color } from "../utils/format.js";
import { createOutput, resolveFormat } from "../utils/output.js";
import { resolveProjectId } from "../utils/project-id.js";
import { CommandError, withSignal } from "../utils/signal.js";

/**
 * Resolve a `plan dep add/remove` invocation into the canonical edge to store
 * plus a plain-English confirmation. gwrk stores edges as `prerequisite →
 * dependent` (the solver runs `from` first). The `--needs` form makes the
 * dependency direction explicit — `dep add <feature> --needs <prerequisite>`
 * reads naturally and can't be pointed backwards. The positional form is kept
 * for compatibility but echoes the resolved order and hints at `--needs`.
 */
export function resolveDepEdge(
  from: string,
  to: string | undefined,
  needs: string | undefined,
  edgeType: string,
): {
  edge: { from_id: string; to_id: string; edge_type: string };
  message: string;
} {
  if (needs !== undefined) {
    if (to !== undefined) {
      throw new CommandError(
        "Pass either a positional <to> or --needs, not both.",
        1,
      );
    }
    // "<from> depends on <needs>": needs is the prerequisite (ships first).
    return {
      edge: { from_id: needs, to_id: from, edge_type: edgeType },
      message: `${from} depends on ${needs} — ${needs} ships before ${from}`,
    };
  }
  if (to === undefined) {
    throw new CommandError(
      "Specify the dependency. Recommended: `dep add <feature> --needs <prerequisite>`. " +
        "Positional form is `dep add <prerequisite> <dependent>`.",
      1,
    );
  }
  // Positional: keep the historical prerequisite → dependent convention.
  return {
    edge: { from_id: from, to_id: to, edge_type: edgeType },
    message:
      `${from} → ${to} (${from} is the prerequisite; ships before ${to}). ` +
      `Tip: use \`dep add ${to} --needs ${from}\` to be explicit.`,
  };
}

function guardEmpty(store: PlanStore) {
  if (store.isEmpty()) {
    const msg = "No build plan data. Run 'gwrk plan seed' or 'gwrk plan init'.";
    logCliError(msg);
    throw new CommandError(msg, 1);
  }
}

interface RemotePlanOptions {
  readonly serverUrl?: string;
  readonly credentialFile?: string;
  readonly credentialOrigin?: string;
  readonly project?: string;
  readonly json?: boolean;
  readonly format?: string;
  readonly all?: boolean;
}

function withRemotePlanOptions(cmd: Command): Command {
  return cmd
    .option("--server-url <url>", "Hosted gwrk server base URL")
    .option("--credential-file <path>", "Path to private API credential file")
    .option(
      "--credential-origin <origin>",
      "Bound HTTPS origin for client credential",
    )
    .option("--project <selector>", "Project slug, ID, repository, or alias")
    .option("--format <format>", "Output format (text, json)");
}

function resolvePlanOutput(options: RemotePlanOptions, command: Command) {
  if (options.json) {
    return createOutput("json");
  }
  if (options.format !== undefined) {
    if (options.format === "text") {
      return createOutput(undefined);
    }
    if (options.format === "json") {
      return createOutput("json");
    }
    throw new CommandError(
      `Unknown format: ${options.format}. Supported: text, json`,
      2,
    );
  }
  try {
    return resolveFormat(command);
  } catch (err) {
    throw new CommandError(err instanceof Error ? err.message : String(err), 2);
  }
}

function tryLoadConfigForRemote(cwd: string):
  | {
      readonly server?: {
        readonly remoteUrl?: string;
        readonly credentialFile?: string;
        readonly credentialOrigin?: string;
      };
      readonly project?: {
        readonly githubRepo?: string;
      };
    }
  | undefined {
  try {
    return loadConfig(cwd);
  } catch (err) {
    if (
      err instanceof Error &&
      err.message.includes("Authentication configuration denied")
    ) {
      throw err;
    }
    const globalPath = path.join(gwrkHome(), "config.json");
    if (!fs.existsSync(globalPath)) return undefined;
    try {
      const parsed = JSON.parse(fs.readFileSync(globalPath, "utf-8")) as {
        server?: {
          remoteUrl?: string;
          credentialFile?: string;
          credentialOrigin?: string;
        };
        project?: {
          githubRepo?: string;
        };
      };
      return parsed && typeof parsed === "object" ? parsed : undefined;
    } catch {
      return undefined;
    }
  }
}

function resolveRemoteClientForPlan(options: RemotePlanOptions) {
  return createConfiguredRemoteClient({
    flags: {
      serverUrl: options.serverUrl,
      credentialFile: options.credentialFile,
      credentialOrigin: options.credentialOrigin,
      project: options.project,
    },
    env: process.env,
    config: tryLoadConfigForRemote(process.cwd()),
  });
}

function handleRemotePlanError(err: unknown): never {
  if (err instanceof RemoteClientError) {
    const message = redactAuthText(err.message);
    let hint = `Verify --server-url (${err.safeUrl}) and network connectivity.`;
    if (
      err.code === "HTTPS_REQUIRED" ||
      err.code === "ORIGIN_MISMATCH" ||
      err.code === "PROFILE_INVALID"
    ) {
      hint =
        "Verify --server-url uses HTTPS and matches --credential-origin and --credential-file.";
    } else if (
      err.serverCode === "AMBIGUOUS_PROJECT_SELECTION" ||
      (err.statusCode === 400 && /select one project/i.test(message))
    ) {
      hint =
        "Pass --project <slug-or-repo>, set GWRK_PROJECT, or configure project.githubRepo in .gwrkrc.json.";
    } else if (err.statusCode === 400) {
      hint =
        "Verify request options and pass --project <slug-or-repo> if required.";
    } else if (err.statusCode === 401 || err.statusCode === 403) {
      hint =
        "Verify --credential-file, --credential-origin, and project role grants.";
    } else if (err.statusCode === 404) {
      hint =
        "Verify --project matches an enrolled project on the remote server.";
    } else if (err.statusCode === 409) {
      hint =
        "Verify the project checkout and build plan graph on the remote server.";
    }
    const full = redactAuthText(
      `Remote plan request failed (${err.code}): ${message}. Hint: ${hint}`,
    );
    logCliError(full);
    throw new CommandError(full, 1);
  }
  const raw = err instanceof Error ? err.message : String(err);
  const full = redactAuthText(
    `Remote plan request failed: ${raw}. Hint: Verify --server-url and connectivity.`,
  );
  logCliError(full);
  throw new CommandError(full, 1);
}

function printVerifyReport(
  results: ReadonlyArray<{
    readonly featureId?: string;
    readonly phaseId?: string;
    readonly status: string;
    readonly reason?: string;
  }>,
  inversions: ReadonlyArray<{
    readonly phaseId: string;
    readonly blockedBy: readonly string[];
  }>,
): void {
  const drifted = results.filter((r) => r.status === "DRIFTED");
  const missing = results.filter(
    (r) =>
      r.status === "MISSING_FROM_GRAPH" || r.status === "MISSING_FROM_SPECS",
  );
  const clean = results.filter((r) => r.status === "CLEAN");

  if (inversions.length > 0) {
    logCliOutput(
      `\n${color.RED}Status Inversions (${inversions.length}):${color.RESET}`,
    );
    logCliOutput(
      `${color.DIM}  A phase recorded finished before the work it depends on.${color.RESET}`,
    );
    for (const inv of inversions) {
      logCliOutput(
        `  ${color.RED}✗${color.RESET} ${inv.phaseId} is finished but waits on: ${inv.blockedBy.join(", ")}`,
      );
    }
    logCliOutput(
      `${color.DIM}  Either the status was promoted without a passing gate, or an edge is missing.${color.RESET}`,
    );
  }

  // Keep this exact wording: ship-feature.sh greps for "No drift".
  if (drifted.length === 0 && missing.length === 0 && inversions.length === 0) {
    logCliOutput(
      `${color.GREEN}✓${color.RESET} No drift detected. ${clean.length} phase(s) clean.`,
    );
    return;
  }

  if (drifted.length > 0) {
    logCliOutput(
      `\n${color.RED}Drift Detected (${drifted.length}):${color.RESET}`,
    );
    for (const d of drifted) {
      logCliOutput(
        `  ${color.RED}✗${color.RESET} ${d.featureId}${d.phaseId ? `/${d.phaseId}` : ""}: ${d.reason}`,
      );
    }
  }

  if (missing.length > 0) {
    logCliOutput(`\n${color.YELLOW}Missing (${missing.length}):${color.RESET}`);
    for (const m of missing) {
      logCliOutput(
        `  ${color.YELLOW}⚠${color.RESET} ${m.featureId}: ${m.reason}`,
      );
    }
  }

  if (clean.length > 0) {
    logCliOutput(
      `\n${color.GREEN}Clean (${clean.length}):${color.RESET} ${clean.map((c) => c.phaseId || c.featureId).join(", ")}`,
    );
  }
}

function printPlanStatusFeatures(
  features: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly status: string;
    readonly phases: ReadonlyArray<{
      readonly id: string;
      readonly name: string;
      readonly status: string;
      readonly health: string;
      readonly spEstimate: number;
    }>;
  }>,
): void {
  const { BOLD, CYAN, GREEN, YELLOW, RED, DIM, RESET } = color;
  logCliOutput(`${BOLD}Build Plan Status${RESET}\n`);

  for (const f of features) {
    let statusColor = RESET;
    if (f.status === "DONE") statusColor = GREEN;
    else if (f.status === "SHIPPED") statusColor = GREEN;
    else if (f.status === "IN_PROGRESS") statusColor = YELLOW;
    else if (f.status === "SPECIFIED" || f.status === "DEFINED")
      statusColor = CYAN;

    logCliOutput(
      `${BOLD}${statusColor}${f.id.padEnd(10)}${RESET} ${BOLD}${f.name}${RESET} [${statusColor}${f.status}${RESET}]`,
    );

    for (const p of f.phases) {
      let pColor = DIM;
      if (p.status === "DONE" || p.status === "SHIPPED") pColor = GREEN;
      else if (p.status === "IN_PROGRESS") pColor = YELLOW;

      let healthIcon = " ";
      if (p.health === "YELLOW") healthIcon = `${YELLOW}⚠${RESET}`;
      else if (p.health === "RED") healthIcon = `${RED}✗${RESET}`;
      else if (p.health === "GREEN") healthIcon = `${GREEN}✓${RESET}`;

      logCliOutput(
        `  ${pColor}↳ ${p.id.padEnd(12)}${RESET} ${p.name.padEnd(35)} ${pColor}${p.status.padEnd(12)}${RESET} ${healthIcon} ${DIM}(${p.spEstimate} SP)${RESET}`,
      );
    }
    logCliOutput("");
  }
}

function printSyncSummary(sync: {
  readonly added: readonly string[];
  readonly skipped: readonly string[];
  readonly phasesInserted: number;
  readonly pruned: readonly string[];
  readonly reconciled: readonly string[];
}): void {
  logCliOutput(
    `Synchronized build plan graph. Added: ${sync.added.length}, Skipped (existing): ${sync.skipped.length}, Phases: ${sync.phasesInserted}`,
  );
  if (sync.added.length > 0) logCliOutput(`  Added: ${sync.added.join(", ")}`);
  if (sync.pruned.length > 0)
    logCliOutput(`  Pruned (no specs/ dir): ${sync.pruned.join(", ")}`);
  if (sync.reconciled.length > 0) {
    logCliOutput("  Reconciled status:");
    for (const r of sync.reconciled) logCliOutput(`    ${r}`);
  }
}

export function createPlanCommand(): Command {
  const planCommand = new Command("plan")
    .description(
      "Build Plan Orchestrator (DAG) — query and manage the project spine",
    )
    .addHelpText(
      "after",
      `
Subcommands:
  status         View per-phase project status
  next           Show ready work items (all deps satisfied)
  critical       Show the critical path
  waves          Show parallel execution waves
  verify         Detect drift between plan and actual state
  sync           Synchronize build plan graph from specs/ (remote or local)
  seed           Seed graph from 000-build-plan.md
  init           Bootstrap graph by scanning specs/ directory
  render         Regenerate 000-build-plan.md from graph
  add/remove     Manage features/phases
  dep add/remove Manage dependency edges
  set            Manual status/SP overrides
  viz            Open interactive graph visualization
  review         Review agent proposals
`,
    );

  /** Guard against empty graph for subcommands that require data */
  withRemotePlanOptions(
    planCommand
      .command("status")
      .description("View project status from the build plan graph")
      .option("--json", "Output in JSON format"),
  ).action(async (options: RemotePlanOptions, command: Command) => {
    await withSignal("plan status", async () => {
      const out = resolvePlanOutput(options, command);
      const remote = resolveRemoteClientForPlan(options);

      if (remote) {
        try {
          const project = remote.config.projectSelector;
          const res = await remote.client.getPlanFeatures(
            project ? { project } : undefined,
          );
          if (out.isJson) {
            out.write(res);
            return;
          }
          printPlanStatusFeatures(res.features);
          return;
        } catch (err) {
          handleRemotePlanError(err);
        }
      }

      const projectId = resolveProjectId(process.cwd());
      const store = new PlanStore(projectId);
      guardEmpty(store);
      const status = store.getPlanStatus();

      if (out.isJson) {
        out.write(status);
        return;
      }

      printPlanStatusFeatures(
        status.features.map((f) => ({
          id: f.id,
          name: f.name,
          status: f.status,
          phases: f.phases.map((p) => ({
            id: p.id,
            name: p.name,
            status: p.status,
            health: p.health,
            spEstimate: p.sp_estimate,
          })),
        })),
      );
    });
  });

  withRemotePlanOptions(
    planCommand
      .command("sync")
      .description("Synchronize the build plan graph from specs/")
      .option("--json", "Output in JSON format"),
  ).action(async (options: RemotePlanOptions, command: Command) => {
    await withSignal("plan sync", async () => {
      const out = resolvePlanOutput(options, command);
      const remote = resolveRemoteClientForPlan(options);

      if (remote) {
        try {
          const project = remote.config.projectSelector;
          const res = await remote.client.syncPlan(
            project ? { project } : undefined,
          );
          if (out.isJson) {
            out.write(res);
            return;
          }
          if (res.commit) {
            logCliOutput(`  Commit: ${res.commit.slice(0, 7)}`);
          }
          printSyncSummary(res.sync);
          return;
        } catch (err) {
          handleRemotePlanError(err);
        }
      }

      const projectRoot = process.cwd();
      const specsDir = path.join(projectRoot, "specs");
      const projectId = resolveProjectId(projectRoot);
      const store = new PlanStore(projectId);
      const sync = store.initFromSpecs(specsDir);
      if (out.isJson) {
        out.write({ ok: true, projectId, sync });
        return;
      }
      printSyncSummary(sync);
    });
  });

  planCommand
    .command("seed")
    .description("Seed the build plan graph from 000-build-plan.md")
    .option("--dry-run", "Show what would be seeded without writing to DB")
    .action(async (options) => {
      await withSignal("plan seed", async () => {
        const projectRoot = process.cwd();
        const planPath = path.join(projectRoot, "specs", "000-build-plan.md");
        const projectId = resolveProjectId(projectRoot);
        const store = new PlanStore(projectId);

        if (options.dryRun) {
          const { parseBuildPlan } = await import("../utils/parser-plan.js");
          const payload = parseBuildPlan(planPath);
          logCliOutput(
            "Dry Run: Seed Payload extracted from 000-build-plan.md",
          );
          logCliOutput(JSON.stringify(payload, null, 2));
          return;
        }

        store.seedFromFile(planPath);
        logCliOutput(
          "Successfully seeded build plan graph from 000-build-plan.md",
        );
      });
    });

  planCommand
    .command("init")
    .description("Initialize the build plan graph by scanning specs/ directory")
    .option("--dry-run", "Show discovered features without writing to DB")
    .action(async (options) => {
      await withSignal("plan init", async () => {
        const projectRoot = process.cwd();
        const specsDir = path.join(projectRoot, "specs");
        const projectId = resolveProjectId(projectRoot);
        const store = new PlanStore(projectId);

        if (options.dryRun) {
          const readiness = store.scanReadiness(specsDir);
          logCliOutput("Dry Run: Discovered features from specs/");
          for (const r of readiness) {
            const phaseInfo =
              r.phases.length > 0
                ? ` (${r.phases.length} phases: ${r.phases.map((p) => `P${p.number}`).join(", ")})`
                : "";
            logCliOutput(
              `  ${r.featureId}: L${r.level} ${r.status}${phaseInfo}`,
            );
          }
          const totalPhases = readiness.reduce(
            (sum, r) => sum + r.phases.length,
            0,
          );
          logCliOutput(
            `\nTotal: ${readiness.length} features, ${totalPhases} phases`,
          );
          return;
        }

        const { added, skipped, phasesInserted, pruned, reconciled } =
          store.initFromSpecs(specsDir);
        logCliOutput(
          `Initialized build plan graph. Added: ${added.length}, Skipped (existing): ${skipped.length}, Phases: ${phasesInserted}`,
        );
        if (added.length > 0) logCliOutput(`  Added: ${added.join(", ")}`);
        if (pruned.length > 0)
          logCliOutput(`  Pruned (no specs/ dir): ${pruned.join(", ")}`);
        if (reconciled.length > 0) {
          logCliOutput("  Reconciled status:");
          for (const r of reconciled) logCliOutput(`    ${r}`);
        }
      });
    });

  // --- Phase 2+ Subcommands (Placeholders with guards) ---

  withRemotePlanOptions(
    planCommand
      .command("next")
      .description("Show items ready to work on (dependencies satisfied)")
      .option("--json", "Output in JSON format"),
  ).action(async (options: RemotePlanOptions, command: Command) => {
    await withSignal("plan next", async () => {
      const out = resolvePlanOutput(options, command);
      const remote = resolveRemoteClientForPlan(options);

      if (remote) {
        try {
          const project = remote.config.projectSelector;
          const res = await remote.client.getPlanWaves({
            ...(project ? { project } : {}),
            all: false,
          });
          const ready = res.waves[0] ?? [];
          if (out.isJson) {
            out.write(ready);
            return;
          }
          if (ready.length === 0) {
            logCliOutput("All build plan items complete.");
            return;
          }
          const { BOLD, GREEN, DIM, RESET } = color;
          logCliOutput(`${BOLD}Ready Work Items${RESET}\n`);
          for (const p of ready) {
            logCliOutput(
              `${BOLD}${GREEN}${p.id.padEnd(12)}${RESET} ${p.name.padEnd(35)} ${DIM}(${p.spEstimate} SP)${RESET}`,
            );
          }
          return;
        } catch (err) {
          handleRemotePlanError(err);
        }
      }

      const projectId = resolveProjectId(process.cwd());
      const store = new PlanStore(projectId);
      guardEmpty(store);
      const solver = await store.getSolver();
      const ready = solver.getReadyQueue();

      if (out.isJson) {
        out.write(ready);
        return;
      }

      if (ready.length === 0) {
        const { features } = store.getPlanStatus();
        const terminal = new Set(["DONE", "SHIPPED", "VERIFIED", "CLOSED"]);
        const missingPlans = features.filter(
          (feature) => feature.phases.length === 0,
        );
        const complete =
          features.length > 0 &&
          features.every(
            (feature) =>
              feature.phases.length > 0 &&
              terminal.has(feature.status) &&
              feature.phases.every((phase) => terminal.has(phase.status)),
          );
        if (complete) {
          logCliOutput("All build plan items complete.");
        } else {
          logCliOutput(
            "No dependency-ready work. Build plan remains incomplete.",
          );
          for (const feature of missingPlans) {
            logCliOutput(
              `  ${feature.id}: no phases. Run 'gwrk define plan ${feature.id}'.`,
            );
          }
        }
        return;
      }

      const { BOLD, GREEN, DIM, RESET } = color;
      logCliOutput(`${BOLD}Ready Work Items${RESET}\n`);
      for (const p of ready) {
        logCliOutput(
          `${BOLD}${GREEN}${p.id.padEnd(12)}${RESET} ${p.name.padEnd(35)} ${DIM}(${p.sp_estimate} SP)${RESET}`,
        );
      }
    });
  });

  withRemotePlanOptions(
    planCommand
      .command("critical")
      .description("Show the critical path through the build plan")
      .option("--json", "Output in JSON format"),
  ).action(async (options: RemotePlanOptions, command: Command) => {
    await withSignal("plan critical", async () => {
      const out = resolvePlanOutput(options, command);
      const remote = resolveRemoteClientForPlan(options);

      if (remote) {
        try {
          const project = remote.config.projectSelector;
          const res = await remote.client.getPlanCritical(
            project ? { project } : undefined,
          );
          if (out.isJson) {
            out.write(res);
            return;
          }
          const { BOLD, RED, YELLOW, RESET, DIM } = color;
          logCliOutput(`${BOLD}Critical Path${RESET}\n`);
          if (res.warnings.length > 0) {
            for (const w of res.warnings) {
              warnCli(`${YELLOW}${w}${RESET}`);
            }
            logCliOutput("");
          }
          logCliOutput(
            res.path
              .map(
                (p) =>
                  `${BOLD}${RED}${p.id}${RESET} ${DIM}(${p.spEstimate} SP)${RESET}`,
              )
              .join(" → "),
          );
          return;
        } catch (err) {
          handleRemotePlanError(err);
        }
      }

      const projectId = resolveProjectId(process.cwd());
      const store = new PlanStore(projectId);
      guardEmpty(store);
      const solver = await store.getSolver();
      const { path, warnings } = solver.getCriticalPath();

      if (out.isJson) {
        out.write({ path, warnings });
        return;
      }

      const { BOLD, RED, YELLOW, RESET, DIM } = color;
      logCliOutput(`${BOLD}Critical Path${RESET}\n`);

      if (warnings.length > 0) {
        for (const w of warnings) {
          warnCli(`${YELLOW}${w}${RESET}`);
        }
        logCliOutput("");
      }

      logCliOutput(
        path
          .map(
            (p) =>
              `${BOLD}${RED}${p.id}${RESET} ${DIM}(${p.sp_estimate} SP)${RESET}`,
          )
          .join(" → "),
      );
    });
  });

  withRemotePlanOptions(
    planCommand
      .command("waves")
      .description(
        "Show parallel execution waves for remaining work (--all for the whole plan)",
      )
      .option("--json", "Output in JSON format")
      .option(
        "--all",
        "Include shipped phases — the plan of record, not current work",
      ),
  ).action(async (options: RemotePlanOptions, command: Command) => {
    await withSignal("plan waves", async () => {
      const out = resolvePlanOutput(options, command);
      const remote = resolveRemoteClientForPlan(options);

      if (remote) {
        try {
          const project = remote.config.projectSelector;
          const res = await remote.client.getPlanWaves({
            ...(project ? { project } : {}),
            all: Boolean(options.all),
          });
          if (out.isJson) {
            out.write(res);
            return;
          }
          const { BOLD, CYAN, RESET, DIM } = color;
          logCliOutput(
            `${BOLD}Parallel Execution Waves${RESET}${options.all ? `${DIM} (entire plan)${RESET}` : `${DIM} (remaining work)${RESET}`}\n`,
          );
          if (res.waves.length === 0) {
            logCliOutput("All build plan items complete.");
            return;
          }
          res.waves.forEach((wave, i) => {
            logCliOutput(`${BOLD}${CYAN}Wave ${i + 1}${RESET}`);
            for (const p of wave) {
              logCliOutput(
                `  ${p.id.padEnd(12)} ${p.name.padEnd(35)} ${DIM}(${p.spEstimate} SP)${RESET}`,
              );
            }
            logCliOutput("");
          });
          if (!options.all) {
            logCliOutput(
              `${DIM}Wave 1 is dependency-ready, not necessarily parallel-safe: check for shared migrations, overlapping deliverables, and single-instance test resources before running two at once.${RESET}`,
            );
          }
          return;
        } catch (err) {
          handleRemotePlanError(err);
        }
      }

      const projectId = resolveProjectId(process.cwd());
      const store = new PlanStore(projectId);
      guardEmpty(store);
      const solver = await store.getSolver();
      // Default to remaining work: a wave list that opens on phases shipped
      // months ago cannot answer "what can I ship in parallel now".
      const waves = options.all
        ? solver.getTopologicalWaves()
        : solver.getRemainingWaves();

      if (out.isJson) {
        out.write(waves);
        return;
      }

      const { BOLD, CYAN, RESET, DIM } = color;
      logCliOutput(
        `${BOLD}Parallel Execution Waves${RESET}${options.all ? `${DIM} (entire plan)${RESET}` : `${DIM} (remaining work)${RESET}`}\n`,
      );

      if (waves.length === 0) {
        logCliOutput("All build plan items complete.");
        return;
      }

      waves.forEach((wave, i) => {
        logCliOutput(`${BOLD}${CYAN}Wave ${i + 1}${RESET}`);
        for (const p of wave) {
          logCliOutput(
            `  ${p.id.padEnd(12)} ${p.name.padEnd(35)} ${DIM}(${p.sp_estimate} SP)${RESET}`,
          );
        }
        logCliOutput("");
      });

      if (!options.all) {
        logCliOutput(
          `${DIM}Wave 1 is dependency-ready, not necessarily parallel-safe: check for shared migrations, overlapping deliverables, and single-instance test resources before running two at once.${RESET}`,
        );
      }
    });
  });

  withRemotePlanOptions(
    planCommand
      .command("verify")
      .description("Detect drift between plan and actual state")
      .option("--json", "Output in JSON format"),
  ).action(async (options: RemotePlanOptions, command: Command) => {
    await withSignal("plan verify", async () => {
      const out = resolvePlanOutput(options, command);
      const remote = resolveRemoteClientForPlan(options);

      if (remote) {
        try {
          const project = remote.config.projectSelector;
          const res = await remote.client.getPlanVerify(
            project ? { project } : undefined,
          );
          if (out.isJson) {
            out.write(res);
            return;
          }
          printVerifyReport(res.results, res.inversions);
          return;
        } catch (err) {
          handleRemotePlanError(err);
        }
      }

      const projectId = resolveProjectId(process.cwd());
      const store = new PlanStore(projectId);
      guardEmpty(store);

      const { DriftDetector } = await import("../engine/drift-detector.js");
      const status = store.getPlanStatus();
      const detector = new DriftDetector({
        features: status.features,
        phases: status.features.flatMap((f) => f.phases),
      });

      const projectRoot = process.cwd();
      const results = detector.verify(projectRoot);

      // The detector compares specs/ against the graph. It cannot see the
      // graph's own edges, so ask the solver whether the statuses are
      // self-consistent: a phase recorded finished before its predecessors is
      // either a status promoted without evidence or a missing edge.
      const inversions = (await store.getSolver()).getStatusInversions();

      if (out.isJson) {
        out.write({ results, inversions });
        return;
      }

      printVerifyReport(results, inversions);
    });
  });

  planCommand
    .command("render")
    .description("Regenerate 000-build-plan.md from the graph state")
    .option("--stdout", "Print to stdout instead of writing to file")
    .action(async (options) => {
      await withSignal("plan render", async () => {
        const projectId = resolveProjectId(process.cwd());
        const store = new PlanStore(projectId);
        guardEmpty(store);
        const projectRoot = process.cwd();
        let projectName = path.basename(projectRoot);
        const configPath = path.join(projectRoot, ".gwrkrc.json");
        if (fs.existsSync(configPath)) {
          const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
          if (
            typeof config.project?.name === "string" &&
            config.project.name.trim()
          ) {
            projectName = config.project.name.trim();
          }
        }
        if (options.stdout) {
          logCliOutput(await store.render(projectName));
          return;
        }

        const planPath = path.join(projectRoot, "specs", "000-build-plan.md");
        const adapter = createSqlitePlanStoreAdapter({
          projectId,
          db: getDb(),
          projectName,
        });
        await adapter.renderToMarkdown(planPath);
        logCliOutput(`Successfully regenerated ${planPath} from graph state.`);
      });
    });

  planCommand
    .command("add <type> <id> [name]")
    .description("Add a feature or phase to the build plan")
    .option(
      "--feature-id <featureId>",
      "Parent feature (required for phase type)",
    )
    .option("--sp <sp>", "SP estimate (for phases)", "0")
    .action(async (type, id, name, options) => {
      await withSignal("plan add", async () => {
        const projectId = resolveProjectId(process.cwd());
        const store = new PlanStore(projectId);

        if (type === "feature") {
          store.addFeature({
            id,
            name: name || id,
            status: "PLANNED",
            sp_total: 0,
          });
          logCliOutput(
            `${color.GREEN}✓${color.RESET} Added feature ${color.BOLD}${id}${color.RESET}`,
          );
        } else if (type === "phase") {
          if (!options.featureId) {
            throw new CommandError(
              "Phase requires --feature-id <featureId>",
              1,
            );
          }
          store.addPhase({
            id,
            feature_id: options.featureId,
            name: name || id,
            status: "PLANNED",
            health: "GREEN",
            sp_estimate: Number.parseInt(options.sp, 10) || 0,
            seq: 0,
          });
          logCliOutput(
            `${color.GREEN}✓${color.RESET} Added phase ${color.BOLD}${id}${color.RESET} to feature ${options.featureId}`,
          );
        } else {
          throw new CommandError(
            `Unknown type '${type}'. Use 'feature' or 'phase'.`,
            1,
          );
        }
      });
    });

  planCommand
    .command("remove <id>")
    .description("Remove a feature or phase from the build plan")
    .option("--type <type>", "Specify 'feature' or 'phase'", "phase")
    .action(async (id, options) => {
      await withSignal("plan remove", async () => {
        const projectId = resolveProjectId(process.cwd());
        const store = new PlanStore(projectId);
        guardEmpty(store);

        if (options.type === "feature") {
          const { deleteFeature } = await import("../db/plan.js");
          deleteFeature(id, projectId);
          logCliOutput(
            `${color.GREEN}✓${color.RESET} Removed feature ${color.BOLD}${id}${color.RESET} and all its phases/edges`,
          );
        } else {
          store.removePhase(id);
          logCliOutput(
            `${color.GREEN}✓${color.RESET} Removed phase ${color.BOLD}${id}${color.RESET}`,
          );
        }
      });
    });

  planCommand
    .command("dep <action> <from> [to]")
    .description(
      "Manage dependency edges (add/remove). Direction is prerequisite → dependent. " +
        "Recommended: `dep add <feature> --needs <prerequisite>`.",
    )
    .option("--type <edgeType>", "Edge type", "DEPENDS_ON")
    .option(
      "--needs <prerequisite>",
      "Declare that <from> depends on <prerequisite> (unambiguous direction)",
    )
    .action(async (action, from, to, options) => {
      await withSignal("plan dep", async () => {
        const projectId = resolveProjectId(process.cwd());
        const store = new PlanStore(projectId);

        if (action !== "add" && action !== "remove") {
          throw new CommandError(
            `Unknown action '${action}'. Use 'add' or 'remove'.`,
            1,
          );
        }

        const { edge, message } = resolveDepEdge(
          from,
          to,
          options.needs,
          options.type,
        );

        if (action === "add") {
          store.addEdge(edge);
          logCliOutput(`${color.GREEN}✓${color.RESET} Added edge: ${message}`);
        } else {
          store.removeEdge(edge.from_id, edge.to_id, edge.edge_type);
          logCliOutput(
            `${color.GREEN}✓${color.RESET} Removed edge: ${message}`,
          );
        }
      });
    });

  planCommand
    .command("set <id>")
    .description("Manually override status, SP, or health")
    .option("--status <status>", "Set status")
    .option("--sp <sp>", "Set SP estimate")
    .option("--health <health>", "Set health (GREEN/YELLOW/RED)")
    .action(async (id, options) => {
      await withSignal("plan set", async () => {
        const projectId = resolveProjectId(process.cwd());
        const store = new PlanStore(projectId);
        guardEmpty(store);

        const updates: Record<string, unknown> = {};
        if (options.status) updates.status = options.status;
        if (options.sp) updates.sp_estimate = Number.parseInt(options.sp, 10);
        if (options.health) updates.health = options.health;

        if (Object.keys(updates).length === 0) {
          throw new CommandError(
            "Provide at least one option: --status, --sp, or --health",
            1,
          );
        }

        store.updatePhase(id, updates);
        logCliOutput(
          `${color.GREEN}✓${color.RESET} Updated phase ${color.BOLD}${id}${color.RESET}: ${Object.entries(
            updates,
          )
            .map(([k, v]) => `${k}=${v}`)
            .join(", ")}`,
        );
      });
    });

  planCommand
    .command("viz")
    .description("Open interactive graph visualization")
    .option("--dry-run", "Show visualization data without opening browser")
    .option("--output <path>", "Write HTML to specific path instead of opening")
    .action(async (options) => {
      await withSignal("plan viz", async () => {
        const projectId = resolveProjectId(process.cwd());
        const store = new PlanStore(projectId);
        guardEmpty(store);

        const status = store.getPlanStatus();
        const solver = await store.getSolver();
        const { path: criticalPath } = solver.getCriticalPath();

        const { generatePlanVizHtml } = await import("../server/plan-viz.js");
        const html = generatePlanVizHtml(
          status.features,
          status.features.flatMap((f) => f.phases),
          status.edges,
          criticalPath.map((p) => p.id),
        );

        if (options.dryRun) {
          logCliOutput("Dry Run: Generated Visualization HTML (truncated)");
          logCliOutput(`${html.substring(0, 500)}...`);
          return;
        }

        const tempPath =
          options.output || path.join(process.cwd(), "dist", "plan-viz.html");
        const distDir = path.dirname(tempPath);
        if (!fs.existsSync(distDir)) {
          fs.mkdirSync(distDir, { recursive: true });
        }

        fs.writeFileSync(tempPath, html, "utf-8");
        logCliOutput(`Visualization generated: ${tempPath}`);

        // Open in default browser
        const { exec } = await import("node:child_process");
        const openCmd = process.platform === "darwin" ? "open" : "xdg-open";
        exec(`${openCmd} "${tempPath}"`, (err) => {
          if (err) {
            logCliError(`Could not open browser: ${err.message}`);
            logCliOutput(`Open manually: file://${tempPath}`);
          }
        });
      });
    });

  const reviewCommand = planCommand
    .command("review")
    .description("Review agent proposals for the build plan");

  reviewCommand
    .command("list")
    .description("List pending proposals")
    .option("--json", "Output in JSON format")
    .action(async (options) => {
      await withSignal("plan review list", async () => {
        const projectId = resolveProjectId(process.cwd());
        const store = new PlanStore(projectId);
        const proposals = store.listProposals();

        if (options.json) {
          logCliOutput(JSON.stringify(proposals, null, 2));
          return;
        }

        if (proposals.length === 0) {
          logCliOutput("No pending proposals.");
          return;
        }

        const { BOLD, CYAN, RESET, DIM, YELLOW, GREEN, RED } = color;
        logCliOutput(`${BOLD}Build Plan Proposals${RESET}\n`);

        for (const p of proposals) {
          let statusColor = YELLOW;
          if (p.status === "APPROVED") statusColor = GREEN;
          if (p.status === "REJECTED") statusColor = RED;

          logCliOutput(
            `${BOLD}${CYAN}${p.id.padEnd(12)}${RESET} [${statusColor}${p.status}${RESET}] ${BOLD}${p.proposal_type}${RESET} for ${p.target_phase_id}`,
          );
          if (p.detail) logCliOutput(`  ${DIM}Detail: ${p.detail}${RESET}`);
          if (p.source) logCliOutput(`  ${DIM}Source: ${p.source}${RESET}`);
          logCliOutput("");
        }
      });
    });

  reviewCommand
    .command("approve <id>")
    .description("Approve a proposal")
    .action(async (id) => {
      await withSignal("plan review approve", async () => {
        const projectId = resolveProjectId(process.cwd());
        const store = new PlanStore(projectId);
        store.approveProposal(id);
        logCliOutput(
          `${color.GREEN}✓${color.RESET} Approved proposal ${color.BOLD}${id}${color.RESET}`,
        );
      });
    });

  reviewCommand
    .command("reject <id>")
    .description("Reject a proposal")
    .action(async (id) => {
      await withSignal("plan review reject", async () => {
        const projectId = resolveProjectId(process.cwd());
        const store = new PlanStore(projectId);
        store.rejectProposal(id);
        logCliOutput(
          `${color.RED}✗${color.RESET} Rejected proposal ${color.BOLD}${id}${color.RESET}`,
        );
      });
    });
  return planCommand;
}

export const planCommand = createPlanCommand();
