# Hosted dispatch recovery review

GO for the reviewed source changes. Blocked: none in source review. Operational acceptance remains a separate gate under Slack core scope review.

## Scope

| Source | Reviewer | Scope | Verdict |
|---|---|---|---|
| Merged PR 252 at 0fd04d80 | Antigravity | Six worker boundary files | GO |
| PR 254 at 58c76caa | Daily-driver delivery chat | Seven verification and lifecycle files | GO |

The two changes overlap in four files. The review covers nine distinct files. The first review checked credential filtering and recovery. The second review checked hosted budgets and verification isolation. It also checked idempotent successful termination.

## Boundaries

| File | Layer | Constraint | Verdict |
|---|---|---|---|
| domain/ship-types.ts | Domain contract | Optional numeric configuration without adapter imports | Pass |
| engine/ship-orchestrator.ts | Workflow engine | Explicit hosted budget with existing fallback | Pass |
| server/dispatch.ts | Driving adapter | Fixed hosted configuration before worker launch | Pass |
| server/ship-process.ts | Process adapter | Bounded lifecycle with filtered environment | Pass |
| server/ship-process-entry.ts | Worker composition | Child execution outside the server loop | Pass |

The changed code adds no HTTP route or public request field. The fixed hosted timeout does not come from an inbound request. Scoped checks retain their six-minute limit. Other callers retain the ten-minute whole-suite default. Interrupted suites remain failed executions even when output contains passing counts.

The hosted outer deadline increases from 60 to 90 minutes. The overall deadline remains independent of inner verification budgets. Deadline expiry still terminates the process group and settles the durable operation.

## Verification

| Check | Target | Result |
|---|---|---|
| Combined TypeScript build | Zero errors | Pass |
| Combined lint | Zero errors | Pass |
| Focused combined suites | 73 tests across four files | Pass |
| Budget regression | Whole-suite override with scoped limit preserved | Pass |
| Interrupted report behavior | Partial output cannot pass | Pass |
| Live forced timeout | Settled lease with zero running descendants | Pass |

The combined local run initially failed one fixture because the launcher inherited GIT_CONFIG_COUNT without its matching key. The corrected launcher cleared that variable. All four suites then passed. Both logs remain preserved. No application change masked that failure.

Antigravity’s original review receipt reports gemini-3.8-flash-high. It records typecheck and lint success. Its five process tests passed. The receipt remains in the operator evidence directory under hosted-dispatch-recovery-merged-review-nov28-result.json.

## Verification isolation

The hosted fixture suite failed with inherited authentication settings and passed with synthetic isolated settings on Linux. Verification now receives a temporary HOME and state directory. Its environment retains declared toolchain controls without server authentication or live state paths. Repository credentials remain available to the coding worker and stay outside verification subprocesses. Success and failure tests verify temporary state cleanup.

One combined macOS run returned EPERM during post-termination cleanup. Six standalone runs did not establish its kernel cause. A deterministic fault probe then proved that a secondary cleanup error could replace the original timeout. The correction makes successful process termination idempotent. Regression tests prove one termination signal and actual descendant exit. They also verify cleanup of temporary verification state.

## Delivery limits

Source clearance does not establish successful hosted delivery. The first live attempts lacked Vitest or lost their lease. The recovered operation later reached its ten-minute baseline limit. It settled as failed and left no worker running. The later reviewed worker result merged through [Worker PR 256](https://github.com/gforge-esc/gwrk/pull/256) after both required CI checks passed. Its saved delivery stage required operator-assisted credential repair. Durable harvest delivered one scoped Slack receipt. A fresh post-release phase must establish unattended completion on the published package. [Integration PR 253](https://github.com/gforge-esc/gwrk/pull/253) records that evidence separately.

The live acceptance workload is GWRK’s TypeScript repository. Other projects need their own toolchain and enrollment checks. Those rollout checks do not reopen completed core phases.

## Completion receipt

The live harvest exposed a hard-coded main branch in Slack completion text. [Receipt correction PR 258](https://github.com/gforge-esc/gwrk/pull/258) removes that false claim. Independent review checked its two-file diff and passing Node 20 and Node 22 CI. The regression asserts the merged-pull-request wording. Original receipts remain unchanged. The next live receipt must use the corrected text.

## Executable setup guide

Final integration CI caught a missing synthetic signing-key input in the executable guide fixture. The guide now requires that input. The corrected fixture also verifies repository-local signing, credential lookup and fetch configuration. All seven Linux runner bundle tests pass locally. The failed integration log remains preserved. Required CI must pass on the corrected head.

## Blocking findings

None in the reviewed source. Live acceptance has its own recorded gates.
