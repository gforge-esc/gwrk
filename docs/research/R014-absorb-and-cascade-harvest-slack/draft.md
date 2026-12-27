---
initiative: absorb-and-cascade-harvest-slack
prefix: R014
methodology: jtbd
status: draft
created: 2026-12-25
updated: 2026-12-26
---

# Absorb and Cascade JTBD Research

Workstation ship stability landed through `cli-v1.6.0-beta.18`, including macOS sleep protection ([PR #308](https://github.com/gforge-esc/gwrk/pull/308)) and `TEST_GATE` retry context ([PR #307](https://github.com/gforge-esc/gwrk/pull/307)). Next, `gwrk` needs one feature implementation report with GitHub iOS deep links and uninterrupted multi-phase shipping. Harvest delivery checks and an always-on `gwrk server` follow. Blocked: none.

## Core thesis

[ABSORB-AND-CASCADE.md](../../product/ABSORB-AND-CASCADE.md) defines four moves. Absorb the real problem. Cascade the ask with clear authority. Stop making people wait on routine approvals. Verify real delivery.

Reviewing individual phase implementations adds zero value. The operator wants to absorb the feature, spec and plan up front. Then `gwrk` should run every phase uninterrupted unless it hits a token limit or an error.

When the feature finishes, `gwrk` delivers one feature implementation report on iOS via Slack and the GitHub app. Because macOS idle sleep is now handled on the workstation ([src/utils/mac-sleep.ts](../../../src/utils/mac-sleep.ts)), the next work builds directly on `cli-v1.6.0-beta.18`.

```mermaid
flowchart LR
  Absorb["Absorb spec and plan"] -->|approves plan| Ship["Ship runs all phases"]
  Ship -->|hits token or error| Alert["Alert operator in Slack"]
  Ship -->|finishes feature| Report["Post feature report"]
  Report -->|deep links to iOS| Review["Review in GitHub iOS"]
  Review -->|merges feature PR| Harvest["Harvest reconciles trunk"]
  Harvest -->|records outcome check| Delivery["Verify real delivery"]
```

## Job stories

| Job | Situation | Motivation | Desired outcome |
|---|---|---|---|
| Absorb specs and plans | A spec or plan finishes drafting | Discuss trade-offs and open GitHub deep links on iOS | Sharpen direction and approve without opening a laptop |
| Run phases uninterrupted | A multi-phase feature starts shipping | Let phases run end to end unless a token limit or error occurs | Eliminate low-value phase reviews and stay off the terminal |
| Review feature report | A feature finishes all phases | Read findings, ADR status, commit count and time on iOS with GitHub deep links | Decide merge or changes in one focused walk review |
| Close and verify delivery | I merge a feature pull request on iOS | Have harvest sync trunk, record the report and prompt a delivery check | Separate Shipping from real user Delivery |
| Operate across projects | Personal and work repos share one Slack workspace | Route commands and reports by enrolled project and role | Manage all repos from one Slack without cross-project leaks |
| Protect wellbeing | I step away to walk, write or run | Receive event-driven push alerts and check `gwrk inbox` on demand | Shipping software supports my health instead of tethering me |

## Current codebase gaps on `cli-v1.6.0-beta.18`

Specs `048-project-identity-slack` and `049-durable-dispatch-harvest` added project scoping, action receipts and durable harvest stages. Releases `beta.15` through `beta.18` hardened gate timeouts and stalls. They also added retry context, auto-update and macOS sleep protection. Seven product gaps still block daily mobile use.

| Surface | Observed behavior | Gap against Absorb and Cascade | Source |
|---|---|---|---|
| Pull request body | Lists per-phase task titles with one `Gates` and `Review` line | Lacks a feature report with findings, ADR status, commits and time | [ship-orchestrator.ts](../../../src/engine/ship-orchestrator.ts#L2384-L2423) |
| Spec and plan cards | Prints local file paths like `specs/048/plan.md` | Cannot deep-link into the GitHub iOS app | [slack-messages.ts](../../../src/server/slack-messages.ts#L390-L497) |
| Interactive `@gwrk` | Matches fixed phrases like `status of the project` | `gwrk server` cannot answer project-grounded follow-up questions | [slack-agent.ts](../../../src/server/slack-agent.ts#L70-L100) |
| Revise buttons | Re-runs `define spec` or `define plan` with no input | Cannot capture what changed in the operator's question | [slack-actions.ts](../../../src/server/slack-actions.ts#L801-L885) |
| View Review button | Re-posts the same pull request URL | Adds no feature report summary or GitHub diff deep link | [slack-actions.ts](../../../src/server/slack-actions.ts#L887-L939) |
| Approve Plan button | Marks status `DEFINED` in `PlanStore` and stops | Does not launch uninterrupted multi-phase shipping | [slack-actions.ts](../../../src/server/slack-actions.ts#L757-L799) |
| Harvest completion | Posts compression metrics and calls merge delivered | Conflates Shipping with Delivery and skips outcome verification | [slack-messages.ts](../../../src/server/slack-messages.ts#L305-L360) |

One infrastructure gap remains alongside those seven defects. Running `gwrk server` on a closed laptop breaks Slack Socket Mode and unattended dispatch. [R013 brief](../R013-hosted-gwrk-server/brief.md) scopes the hosted Linux runner needed for lid-closed operation.

## Feature implementation report contract

Replace per-phase review prompts with one feature-level report in the pull request body and Slack thread.

| Section | Contents |
|---|---|
| Bottom line | Feature outcome, gate status and deep link to GitHub iOS PR |
| Notable findings | Surprising discoveries, edge cases and trade-offs found during execution |
| Architectural decisions | ADRs maintained and any ADR challenged or bent along the way |
| Execution ledger | Total commits, phases completed and approximate implementation time |
| Deep links | Canonical GitHub URLs to PR files, spec and plan for iOS |

## Desired outcomes and targets

| Outcome | Metric | Target | Current verdict |
|---|---|---|---|
| Workstation sleep survival | Mac idle sleep during ship, gate or define | Zero false timeouts on wake | Passes (`beta.18`) |
| Uninterrupted multi-phase runs | Human approvals required between phases | 0 pauses except token limits or errors | Fails |
| Feature report review | Time to decide merge or changes on iOS | Under 2 minutes via Slack and GitHub app | Unmeasured |
| GitHub iOS deep linking | Spec, plan and PR cards using canonical GitHub URLs | 100% open directly in GitHub iOS | Fails |
| Honest delivery tracking | Merge receipt separates Shipping from Delivery | 100% state next delivery check | Fails |
| Lid-closed server execution | Slack, dispatch and harvest run with laptop closed | 100% on enrolled hosted projects | Unmeasured |

## Decisions locked and open

| Topic | Status | Direction |
|---|---|---|
| Workstation sleep | Shipped | Fixed in [PR #308](https://github.com/gforge-esc/gwrk/pull/308) (`cli-v1.6.0-beta.18`) |
| Multi-phase stops | Locked | Stop only on per-feature token budget, quota exhaustion or error |
| Phase vs feature review | Locked | Zero per-phase review and one feature implementation report at completion |
| Notification model | Locked | Event-driven push plus ad hoc `gwrk inbox` or `gwrk update` pull |
| Interaction surface | Open | Decide between Slack 100% vs Slack comms-out plus `gwrk` MCP for Gemini and Claude |

## Next steps to build off `cli-v1.6.0-beta.18`

Build the first two specs immediately because neither waits on the Slack-versus-MCP decision. Use the first two ships to validate the mobile review loop on real work before locking Step 3.

| Step | Candidate spec | Scope | Dependency |
|---|---|---|---|
| 1 | `054-feature-implementation-report` | Upgrade `buildPrBody` and Slack `reviewReady` with findings, ADR status, commits, time and GitHub iOS deep links | None |
| 2 | `055-uninterrupted-ship-harvest-delivery` | Run all phases stopping only on token budget, quota or error and split harvest Shipping from Delivery | Step 1 |
| 3 | `056-mobile-interaction-surface` | Pick Slack 100% vs Slack plus `gwrk` MCP, ship deep-linked cards, `gwrk inbox` and plan cascade | Resolve open interaction decision |
| 4 | `057-hosted-daily-driver-cutover` | Complete [R013 brief](../R013-hosted-gwrk-server/brief.md) hosted `gwrk server` rollout for enrolled personal and work repos in `gforge-esc` Slack | Steps 1 to 3 |

### Immediate actions

1. Commit `R014` on `feat/r014-absorb-cascade-research` and merge to `develop`.
2. Scaffold Step 1 with `gwrk define spec feature-implementation-report --refs docs/research/R014-absorb-and-cascade-harvest-slack/draft.md`.
3. Scaffold Step 2 with `gwrk define spec uninterrupted-ship-harvest-delivery --refs docs/research/R014-absorb-and-cascade-harvest-slack/draft.md`.
4. Run Steps 1 and 2 on one real work feature from iOS, then lock Slack-versus-MCP and start Step 3.
