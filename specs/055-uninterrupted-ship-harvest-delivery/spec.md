# Uninterrupted multi-phase ship and harvest delivery split

Run multi-phase features end to end without inter-phase review pauses. Stop only on token budget or quota exhaustion or error. Separate harvest Shipping from Delivery outcome checks. Blocked: none.

## Context

[R014 research draft](../../docs/research/R014-absorb-and-cascade-harvest-slack/draft.md) and [ABSORB-AND-CASCADE.md](../../docs/product/ABSORB-AND-CASCADE.md) establish that per-phase review pauses add zero value. Approving a plan should ship every phase sequentially and produce one feature implementation report (`054`). Merging that pull request proves Shipping, not real user Delivery.

## Functional requirements

- FR-001. Pure domain stop policy (`src/domain/ship-budget.ts`) decides whether a multi-phase ship continues after a phase finishes. Continue unless per-feature `maxTokens` is exceeded or agent quota is exhausted or an unrecoverable stage error occurred.
- FR-002. Slack `approve_plan` updates `PlanStore` to `DEFINED` and launches uninterrupted multi-phase shipping (`gwrk ship <feature> --worktree`) using the existing durable action receipt path.
- FR-003. Pure domain delivery policy (`src/domain/delivery-check.ts`) separates `ShippingStatus` (`SHIPPED`) from `DeliveryStatus` (`PENDING_DELIVERY_CHECK` | `DELIVERED` | `NOT_DELIVERED`) and builds the next Delivery check prompt from feature metadata.
- FR-004. Harvest (`src/adapters/harvest/index.ts`) reads `specs/<feature>/.gwrk/runs/feature-report.json` when present and passes Shipping vs Delivery state into `MessageBuilder.doneDone`.
- FR-005. `MessageBuilder.doneDone` in `src/server/slack-messages.ts` states that the PR merged (`SHIPPED`) and delivery verification is pending (`PENDING_DELIVERY_CHECK`). It shows the next Delivery check prompt and GitHub deep link when available.

## Acceptance assertions

- `pnpm test -- src/domain/ship-budget.test.ts src/domain/delivery-check.test.ts src/server/slack-messages.test.ts src/server/slack-actions.test.ts src/architecture.test.ts` exits `0`.
- `pnpm build && pnpm lint && node dist/cli.js define adr --check` exits `0`.
