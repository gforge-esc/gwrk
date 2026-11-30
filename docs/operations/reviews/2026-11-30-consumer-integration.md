# Consumer integration review

Independent source review is GO. The final pull request still requires full continuous integration before merge. David retains merge and deployment approval. The RSU project remains paused.

## Scope

The independent reviewer examined the implementation and all review repairs. The reviewed functional source commit is `19da2a7ab9468f06dbb10f00cb4ff489d9fc5466`. The final documentation commit adds this report and formats one test fixture.

| Requirement | Implementation | Verdict |
|---|---|---|
| Consumer branch policy | Enrolled trunk and feature namespace with approved source ancestry | PASS |
| Harvest branch policy | Configured namespace with repository and phase validation | PASS |
| Notification privacy | Metadata-only policy before persistence and delivery | PASS |
| Independent review routing | Explicit review backend with qualified route precedence | PASS |
| Consumer test generation | Declared harness and strict file intents through executable gates | PASS |

The reviewer used the code-review skill and its API specialist rubric. The reviewer made no candidate changes and accessed no consumer source or evidence.

## Verification

| Check | Target | Result | Evidence |
|---|---|---|---|
| Build | Final source | PASS | Normal commit hooks and build log |
| Lint | Tracked candidate | PASS | 604 files checked |
| Focused regression | Consumer boundaries | PASS | 386 tests with one existing skip |
| Repaired suites | All originally failing files | PASS | 118 tests |
| Node gate regression | Coverage-to-task mapping | PASS | Generated gate executes node:test |
| Guide links | Generator contracts | PASS | Nine checks |
| Browser navigation | Rebuilt public guides | PASS | Twelve tests |
| Native Antigravity | Synthetic Node consumer | PASS | Matching requested and observed model |
| Final full suite | Exact pull request head | REQUIRED | CI status on the pull request |

The initial full run reported 18 failures across four files. Its evidence remains preserved. Subsequent regressions reproduce the underlying failures. The repaired suites pass. The final head requires a stable full Linux run.

## Resolved findings

Ship now reuses a compatible feature branch from trunk after validating source ancestry. A real Git regression confirms that another worktree retains its branch.

Review defaults no longer override qualified review models or effort. Provider-default reviews receive no legacy model or effort override. Explicit review routing keeps its backend and model protection.

The workflow runtime rejects explicit timeouts before artifact parsing. A contradictory success payload cannot establish completion.

The registry supports enrollment during historical migration stages. Explicit consumer policies require their storage migration. A missing policy column causes failure before mutation. The upgrade regression preserves the original historical fixtures.

The test workflow uses one artifact-writing contract. The runner validates every intent before applying files. It requires tests and the feature coverage matrix. Failed output and old files cannot convert an incomplete attempt into success.

Coverage rows accept yes or true while retaining the legacy marker. Gate generation maps .mjs tests to source tasks. Node projects receive no implicit linter unless they declare one. A phase label in the Gate column fails validation.

## Native compatibility check

The operator ran one synthetic Node consumer through the corrected test workflow using Antigravity. The requested and observed model was `gemini-3.8-flash-high`. Credit spending was disabled. No household evidence entered the fixture.

The final run returned complete test and matrix artifacts. The real Node test failed on the intended assertion. Deterministic gate generation produced one gate with no invalid task IDs. That gate also failed on the intended assertion. Production source stayed unchanged.

The first attempt established test generation but supplied an invalid phase label as a gate. Its assessment rejects downstream acceptance and preserves the original receipt. The corrected run followed stronger behavioral regressions. This check promotes no model.

## Work-agent feedback

The candidate also fixes four confirmed consumer issues:

- Explicit numbered feature names preserve their number and reject collisions.
- Empty or blocked phase graphs no longer report completion.
- Rendered plans use consumer identity and valid relative architecture links.
- Specification prompts use the CLI-provided feature directory without missing external scripts.

Specification and test-generation commits preserve unrelated staged work.

| Other report | Assessment | Next evidence |
|---|---|---|
| Long argument exits 137 | Unverified | Captured process and adapter diagnostics |
| Apostrophe in plugin identifier | Confirmed schema rejection | Plugin owner supplies a canonical identifier migration |
| Missing Node 26 native binding | Not reproduced locally | Installation and native rebuild diagnostics |
| Stale work-machine launcher | Reported local configuration | Work agent verifies the resolved executable |

These reports do not authorize changes to the work project's decisions or application.

## Delivery boundary

This review covers the source candidate. It does not install a release or deploy the hosted service. Published beta.5 lacks the new consumer options. Consumer execution remains paused until the approved corrected release and its acceptance checks are ready.

The companion registry duplicates none of the changed built-in workflows or adapters. Its existing core guide links continue to resolve to the core documentation.
