/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import fs from "node:fs";
import path from "node:path";
import { Command, Option } from "commander";
import {
  logCliError,
  logCliOutput,
  setCliExitCode,
  warnCli,
} from "../adapters/cli/output-scope.js";
import type { RouteMode } from "../application/models/resolve-route.js";
import { finishRun, startRun } from "../db/runs.js";
import { DefineOrchestrator } from "../engine/define-orchestrator.js";
import { DefineStage } from "../engine/define-types.js";
import { PlanStore } from "../engine/plan-store.js";
import { banner, fail, success } from "../utils/format.js";
import { readStdin } from "../utils/output.js";

import { withParentFlags } from "../utils/command-flags.js";
import {
  commitPaths,
  getCurrentBranch,
  getCurrentCommit,
  getDiffStats,
} from "../utils/git.js";
import { generateRunId, writeManifest } from "../utils/manifest.js";
import { resolveProjectId } from "../utils/project-id.js";
import { readRefsContent } from "../utils/read-refs.js";
import { resolveAgent } from "../utils/resolve-agent.js";
import { resolveFeature } from "../utils/resolve-feature.js";
import { scaffoldFeature } from "../utils/scaffold-feature.js";
import { CommandError, withSignal } from "../utils/signal.js";

export const createSpecifyCommand = () =>
  new Command("spec")
    .description("Create or refine a feature specification")
    .addHelpText(
      "after",
      `
Examples:

  New feature (name auto-generated from description):
    gwrk define spec --input-file brief.md

  New feature (explicit name + description):
    gwrk define spec "oauth2-integration" "Add OAuth2 support with PKCE flow"

  Rework an existing spec:
    gwrk define spec 014 "Refine the plugin section"
    gwrk define spec 014-plugin-system "Add enforcement skill scaffolding"

  With reference docs:
    gwrk define spec polyglot-monorepo "Define monorepo support" --refs docs/research/R010/draft.md
    gwrk define spec 020 --refs docs/research/R010/draft.md

  Long descriptions or rework instructions (read directly from a file):
    gwrk define spec oauth2-integration --input-file brief.md
    gwrk define spec 001 --input-file amendments.md

  Via stdin (POSIX shells):
    gwrk define spec 001 < amendments.md
    gwrk define spec 001 <<'EOF'
Refine the authentication section.
EOF

  If piping fails, use --input-file for instructions or --refs for source material.
  --refs accepts a file or recursively reads Markdown files in a directory.

Arguments:
  The first argument is EITHER:
    - A feature name/slug for a NEW feature ("oauth2-integration")
    - A feature ID for an EXISTING feature (014 or 014-plugin-system)
  Omit the feature name and supply the description through --input-file or stdin
  to generate the feature name. If using stdin, omit the description argument.
`,
    )
    .argument(
      "[feature-name-or-id]",
      "Feature name/slug (new) or feature ID (existing). Omit to auto-generate from description.",
    )
    .argument(
      "[description]",
      "Feature description (new) or rework instructions (existing)",
    )
    .option(
      "--input-file <path>",
      "Read description or rework instructions from a UTF-8 file instead of stdin or the description argument",
    )
    .option(
      "--refs <path>",
      "Read reference material from a file or directory of Markdown files",
    )
    .addOption(
      new Option("--route <mode>", "Model routing mode").choices([
        "pinned",
        "provider-default",
      ]),
    )
    .option("--dry-run", "Print the command without executing")
    .action(
      async (
        featureArg: string | undefined,
        prompt: string | undefined,
        opts: {
          refs?: string;
          inputFile?: string;
          dryRun?: boolean;
          route?: RouteMode;
        },
        command: Command,
      ) => {
        // --refs and --dry-run are declared on BOTH `define` and here, so commander
        // binds them to the parent and this command's own opts() arrives empty.
        // biome-ignore lint/style/noParameterAssign: merge parent commander flags
        opts = withParentFlags(opts, command);
        await withSignal("define spec", async () => {
          const cwd = process.cwd();
          const route = resolveAgent("define", cwd, { routeMode: opts.route });
          const { backend, model } = route;
          const specsDir = path.join(cwd, "specs");

          // Read prompt/stdin BEFORE resolution — we need the prompt to decide
          // whether a missing feature is an error or a creation intent.
          let effectiveInput = prompt;
          if (opts.inputFile) {
            if (prompt !== undefined) {
              throw new CommandError(
                "Use either --input-file or the description argument.",
                2,
              );
            }
            effectiveInput = fs.readFileSync(opts.inputFile, "utf-8").trim();
            if (!effectiveInput)
              throw new CommandError(
                `Input file is empty: ${opts.inputFile}`,
                2,
              );
          } else if (!effectiveInput && !process.stdin.isTTY) {
            const stdinContent = await readStdin();
            if (stdinContent.trim()) {
              effectiveInput = stdinContent.trim();
            }
          }

          // --- Resolve or scaffold the feature ---
          let feature: string;

          if (!featureArg) {
            // No feature arg → creation mode. Prompt is the description.
            if (!effectiveInput) {
              throw new CommandError(
                `Feature description required.\n\nUsage:\n  gwrk define spec --input-file brief.md                  # auto-generate name\n  gwrk define spec "feature-name" "Description"           # explicit name + description\n  gwrk define spec < brief.md                            # read stdin`,
                2,
              );
            }
            if (opts.dryRun) {
              feature = "dry-run-feature";
            } else {
              const result = scaffoldFeature(specsDir, effectiveInput);
              feature = result.featureId;
              logCliOutput(`Created: ${feature}`);
            }
          } else {
            // Feature arg provided → try to resolve
            try {
              feature = resolveFeature(featureArg, cwd);
            } catch {
              // Not found. If prompt exists → scaffold with explicit slug.
              if (effectiveInput) {
                if (opts.dryRun) {
                  feature = featureArg;
                } else {
                  const result = scaffoldFeature(specsDir, effectiveInput, {
                    shortName:
                      featureArg.replace(/^\d+-/, "").length > 0
                        ? featureArg
                        : undefined,
                    number: /^\d+$/.test(featureArg)
                      ? undefined // auto-number, featureArg is just a bare number with no slug
                      : undefined,
                  });
                  feature = result.featureId;
                  logCliOutput(`Created: ${feature}`);
                }
              } else {
                throw new CommandError(
                  `Feature "${featureArg}" not found and no description was provided.\n\nDid you mean to create a new feature?\n  gwrk define spec "${featureArg}" "What this feature does"\n                     ↑ name/slug       ↑ description\n\nTo generate a feature name from a description file:\n  gwrk define spec --input-file brief.md\n\nTo rework an existing feature, use its ID:\n  gwrk project specs                         # list available features`,
                  1,
                );
              }
            }
          }

          // Detect mode: rework (spec.md already has content) vs new
          const specDir = path.join(cwd, "specs", feature);
          const specFile = path.join(specDir, "spec.md");
          const specExists = fs.existsSync(specFile);
          const specHasContent =
            specExists && fs.readFileSync(specFile, "utf-8").trim().length > 0;
          // Template-only files don't count as "rework" — only files that have been
          // through at least one spec generation pass.
          const isRework =
            specHasContent &&
            !fs.readFileSync(specFile, "utf-8").includes("{{FEATURE_NUMBER}}");

          // Build the effective prompt
          let effectivePrompt: string;
          if (isRework) {
            const reworkInstructions =
              effectiveInput || "Review and refine this specification";
            effectivePrompt = `REWORK existing spec for feature ${feature}.\n\nExisting spec: specs/${feature}/spec.md\n\nRework instructions: ${reworkInstructions}`;
          } else {
            if (!effectiveInput) {
              throw new CommandError(
                `No spec found at specs/${feature}/spec.md and no prompt provided.\nFor new specs, provide a description:\n  gwrk define spec ${feature} "Description of the feature"`,
                1,
              );
            }
            effectivePrompt = `Create a NEW spec for feature ${feature}.\n\nDescription: ${effectiveInput}`;
          }

          // Inject refs as authoritative source material (file or directory/vault).
          if (opts.refs) {
            const resolvedRefs = path.resolve(opts.refs);
            if (!fs.existsSync(resolvedRefs)) {
              throw new CommandError(
                `Reference file not found: ${opts.refs}\nResolved to: ${resolvedRefs}`,
                1,
              );
            }
            const refsContent = readRefsContent(resolvedRefs);
            effectivePrompt = [
              `<reference_document source="${opts.refs}" authority="primary">`,
              refsContent,
              "</reference_document>",
              "",
              effectivePrompt,
              "",
              "CRITICAL REMINDER: The <reference_document> above is the AUTHORITATIVE source of requirements. Every screen name, role, data source, acceptance criterion, and technical constraint from the reference document MUST appear verbatim in the spec. Do NOT substitute generic defaults for specific names defined in the reference document.",
            ].join("\n");
          }

          const mode = isRework ? "rework" : "new";

          // A preview must leave no trace: `startRun` used to fire before anything
          // consulted --dry-run, leaving a run row that never finishes (NULL
          // exit_code). `runs` is what harvest correlates against and what
          // getShippedPhases reads, so a row for work that never happened is
          // false evidence. -1 is the same sentinel a failed ledger write uses.
          const runId = opts.dryRun
            ? -1
            : startRun({
                feature_id: feature,
                command: "define spec",
                agent_backend: backend,
                workflow: "specify",
              });

          if (opts.dryRun && route.preflightBanner) {
            logCliOutput(route.preflightBanner);
          }
          banner("define spec", {
            Agent: backend,
            Feature: feature,
            Mode: mode,
            ...(prompt
              ? {
                  Prompt: `"${prompt.slice(0, 80)}${prompt.length > 80 ? "…" : ""}"`,
                }
              : {}),
            "Run ID": opts.dryRun ? "dry-run" : `${runId}`,
            ...(opts.refs ? { Refs: opts.refs } : {}),
          });

          const startTime = Date.now();
          const startedAt = new Date().toISOString();
          let finished = false;

          try {
            const orchestrator = new DefineOrchestrator(
              {
                featureId: feature,
                backend,
                model,
                effort: route.effort,
                routeMode: route.routeMode,
                cwd,
                refs: opts.refs,
                dryRun: opts.dryRun,
                quiet: true,
              },
              {
                stage: DefineStage.SPECIFY,
                featureId: feature,
                startedAt,
                runId: `define-spec-${feature}-${Date.now()}`,
                backend,
              },
            );

            let observedModel: string | undefined;
            const exitCode = await orchestrator.runLoop(effectivePrompt, {
              stopAfterOne: true,
              onSpecified: (identity) => {
                observedModel = identity;
              },
            });

            if (exitCode !== 0) {
              throw new Error(
                `Workflow execution failed with exit code ${exitCode}`,
              );
            }

            if (opts.dryRun) {
              return;
            }

            const durationS = Math.round((Date.now() - startTime) / 1000);

            finishRun(runId, { exit_code: 0, duration_s: durationS });
            finished = true;
            success("define spec", durationS, runId);

            // Write Execution Manifest (ADR-003)
            try {
              const finishedAt = new Date().toISOString();
              const gitCommit = getCurrentCommit(cwd);
              const gitBranch = getCurrentBranch(cwd);
              const { filesChanged, linesAdded, linesDeleted } = getDiffStats(
                cwd,
                `${gitCommit}~1`,
              );

              const manifestId = generateRunId(startedAt, "define", "p00");
              const featureDir = path.join(cwd, "specs", feature);

              writeManifest(featureDir, {
                runId: manifestId,
                feature,
                phase: "p00",
                command: "define spec",
                agent: backend,
                model: model ?? "unknown",
                requestedModel: route.requestedModel,
                requestedEffort: route.effort,
                routeMode: route.routeMode,
                fallbackReason: route.fallbackReason,
                observedModel,
                startedAt,
                finishedAt,
                durationS,
                exitCode: 0,
                attempt: 1,
                filesChanged,
                linesAdded,
                linesDeleted,
                gitCommit,
                gitBranch,
                digest: [],
              });
            } catch (manifestError) {
              warnCli(
                `Warning: Could not write execution manifest: ${manifestError}`,
              );
            }

            // Commit ONLY the manifest we just wrote — never the caller's tree.
            commitPaths(
              cwd,
              `chore(${feature}): define spec execution manifest`,
              [path.join("specs", feature, ".gwrk", "runs")],
            );

            const planStore = new PlanStore(resolveProjectId(cwd));
            planStore.handleDefineComplete({
              featureId: feature,
              status: "SPECIFIED",
            });
          } catch (err: unknown) {
            const durationS = Math.round((Date.now() - startTime) / 1000);
            const msg = err instanceof Error ? err.message : String(err);
            if (!finished) {
              finishRun(runId, {
                exit_code: 1,
                duration_s: durationS,
              });
            }
            fail("define spec", 1, durationS, runId);
            logCliError(msg);
            setCliExitCode(1);
          }
        });
      },
    );

export const specifyCommand = createSpecifyCommand();
