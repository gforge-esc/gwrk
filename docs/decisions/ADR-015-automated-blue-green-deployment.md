# ADR-015: Automated Blue-Green Deployment

> **Status:** Proposed
> **Date:** 2026-11-30
> **Decision:** Use two release-pinned HTTP slots with one transferable background-effects owner and a pipeline-owned deployment controller.
> **Constraint:** Hosted deployment MUST preserve one background-effects owner, MUST verify schema compatibility before standby startup and MUST NOT restore an old database snapshot as code rollback after accepting later writes.
> **Depends on:** ADR-002 (SQLite Execution Ledger), ADR-011 (Hexagonal Layering), ADR-014 (Hosted Production Authentication)
> **Supersedes:**
> **Author:** GWRK coordinator · **Decision Scope:** Hosted release automation and runtime ownership

## Context

The Release workflow builds packages. An operator still installs and activates them. The current server couples HTTP startup to dispatch recovery and Slack. It gets an exclusive ledger lock. Running two copies would violate that ownership model.

## Decision

Each slot serves HTTP through the existing authentication gateway. Both use one live ledger under shared lifetime locks. Only the exclusive effects owner performs recovery or background work. Standby operational requests receive HTTP 503 until promotion.

The host controller stages and checks a candidate before draining the incumbent. It promotes the candidate before switching traffic. It preserves the old slot for code rollback. A drain timeout retains work and ownership. It cancels deployment.

Automatic deployment initially requires identical migration names and digests. Schema changes require a separate reviewed compatibility path. Database migration and offline restore require exclusive ledger ownership.

The Release workflow gets short-lived AWS credentials through OpenID Connect. A fixed Systems Manager document invokes a root-owned host controller. Routine deployment requires neither a language model nor a developer laptop.

## Consequences

Code rollback preserves the live ledger. Authentication configuration remains stable across releases. The first installation needs a bounded conversion from the legacy unit. Schema-changing releases stop before activation until a compatible migration path exists.

The deployment plan and acceptance evidence live in [Automated blue-green deployment](../operations/blue-green/plan.md).
