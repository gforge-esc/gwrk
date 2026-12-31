---
initiative: absorb-and-cascade-harvest-slack
prefix: R014
methodology: jtbd
status: open
created: 2026-12-25
updated: 2026-12-31
---

# Absorb and Cascade for Harvest and Slack

Slack and harvest must carry absorb and cascade so the operator can review and unblock work from an iPhone. Workstation ship stability shipped in `cli-v1.6.0-beta.18`. The remaining bottleneck is mobile review, uninterrupted shipping and always-on `gwrk server`. Blocked: none.

## Objective

Define the Jobs to Be Done (JTBD) and next build sequence so `gwrk` removes the merge bottleneck. Anchor every requirement in [ABSORB-AND-CASCADE.md](../../product/ABSORB-AND-CASCADE.md) and the `cli-v1.6.0-beta.18` codebase.

## Problem statement

The operator stopped using `gwrk` harvest and Slack because neither delivered reliable daily value. Four pains drive this research.

- The operator is a recurring bottleneck to pull request merges.
- Sitting at a computer to babysit `gwrk ship` harms physical health and personal wellbeing.
- The operator wants to absorb features and plans, then review one feature implementation report on a walk.
- Outside chosen work windows, the operator wants to write or run without work stalling or demanding attention.

## Baseline landed in `cli-v1.6.0-beta.18`

Four operational fixes shipped before this research cascades into feature specs.

- [PR #308](https://github.com/gforge-esc/gwrk/pull/308) closed [Issue #302](https://github.com/gforge-esc/gwrk/issues/302) by keeping macOS awake during runs and rerunning steps stopped by sleep.
- [PR #307](https://github.com/gforge-esc/gwrk/pull/307) recorded `TEST_GATE` failure context so retries fix real errors.
- [PR #300](https://github.com/gforge-esc/gwrk/pull/300) fixed workstation auto-update progress, prebuilt SQLite and interrupt recovery.
- [PR #301](https://github.com/gforge-esc/gwrk/pull/301) merged [ABSORB-AND-CASCADE.md](../../product/ABSORB-AND-CASCADE.md) into `develop` and `main`.

## Operator environment

| Surface | Setup |
|---|---|
| Mobile device | iOS |
| Slack workspace | `gforge-esc` on Slack mobile and work laptop |
| Slack accounts | `gonzodbg@gmail.com` and invited work account `dgonzalez@wisecode.ai` |
| GitHub mobile | GitHub iOS app installed for Universal Link deep links |
| Hosted runner host | Single-operator AWS host (`gwrk.gforge.ai`, `gwrk-vpc`) for `gwrk`, personal repos, and `wisecodeai/daybook` using fail-closed per-org GitHub tokens |
| Work laptop | Runs local `gwrk ship` for heavy Daybook runs and phones home to `gwrk.gforge.ai` |
| Primary AI accounts | Gemini on Google Ultra (highest quota for refinement) and Claude (work validation) |

## Research questions

1. How should feature pull request bodies and Slack cards use GitHub iOS deep links for a two-minute walk review?
2. How should multi-phase features run uninterrupted, stopping only for token limits or errors?
3. Should absorb and revise live 100% in Slack, or split across Slack comms-out and a `gwrk` MCP server?
4. What must change in harvest so a feature merge reconciles trunk and prompts a real Delivery check?

## Primary sources

| Source | Role |
|---|---|
| [ABSORB-AND-CASCADE.md](../../product/ABSORB-AND-CASCADE.md) | Operating thesis for absorb, cascade, authority and delivery |
| [Issue #302](https://github.com/gforge-esc/gwrk/issues/302) | Closed macOS idle sleep issue fixed in `cli-v1.6.0-beta.18` ([PR #308](https://github.com/gforge-esc/gwrk/pull/308)) |
| [2026-11-11-daily-driver-audit.md](../2026-11-11-daily-driver-audit.md) | Prior operational audit of daemon, Slack and harvest |
| [R013 brief](../R013-hosted-gwrk-server/brief.md) | Hosted runner plan for unattended execution while the laptop sleeps |
| [048-project-identity-slack](../../../specs/048-project-identity-slack/spec.md) | Implemented project identity and Slack authorization spec |
| [049-durable-dispatch-harvest](../../../specs/049-durable-dispatch-harvest/spec.md) | Implemented durable dispatch and harvest recovery spec |

## Outputs

- JTBD research draft and build cascade at [draft.md](draft.md)
- Ordered feature specs ready for `gwrk define spec`
