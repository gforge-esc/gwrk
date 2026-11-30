# Stress test: automated blue-green deployment

APPROVE. The revised plan defines bootstrap recovery and preserves live writes during code rollback. Blocked: nothing.

## Dependencies

| Phase | Depends on | Blast radius | Rollback |
|---|---|---|---|
| Runtime | None | Low | None stated |
| Host controller | Runtime | Low | Controller recovery |
| Pipeline | None | Low | None stated |
| Verification | Runtime, host controller, pipeline | Medium | None stated |
| Bootstrap | Verification and code approval | High | Saved service, gateway and pointers after owner drain |
| Acceptance | Bootstrap | High | Controller code rollback against the live ledger |

Runtime, controller and pipeline implementation occur in isolated checkouts. Their production effects begin at bootstrap. The plan names each phase's input, output and owner.

## Critical path

Runtime to Host controller to Verification to Bootstrap to Acceptance. Length: five phases. The plan states no durations. Pipeline work runs in parallel.

## Failure scenarios

| Root cause | Phase | Prevention | Early signal |
|---|---|---|---|
| Legacy service conversion fails | Bootstrap | Saved configuration and drained ownership before recovery | Slot and service ownership checks |
| Drain expires during a transport stop | Runtime | Retain ownership until resume completes | Fenced draining status |
| Controller stops during traffic transfer | Host controller | Persist intent and original pointers | Unfinished deployment journal |
| Candidate changes database schema | Host controller | Require identical migration digests | Compatibility rejection before startup |
| Deployment identity or permissions are wrong | Pipeline | Fixed document and source verification | Preflight and SSM receipt failure |

## Alternatives

| Alternative | Critical path length | Top blast radius | Against the plan |
|---|---|---|---|
| Simplest | Five phases | High | Equal dependency count despite combined labels |
| Most parallel | Five phases | High | Equal, with independent runtime and pipeline work |
| Most conservative | Five phases | High | Equal after explicit bootstrap and acceptance recovery |

A stop-and-restart deployment does not meet the stated blue-green goal. A separate background-worker service adds another extraction without removing the ownership handoff requirement.

## Assumptions

- Production remains unchanged while implementation and verification proceed.
- David retains approval for production bootstrap.
- The administrator will verify SSM registration and the scoped deployment role before activation.
- Routine releases initially require identical migration inventories.
- The fixed authentication edge remains in place.
- Implementation defects are tracked in the separate independent code review.
