# Blue-green deployment independent review

GO for code commit `85489ae070787d2dbf8ebbbffd737d74297e1dac`. No blocking source findings remain. Blocked: required remote continuous integration before merge. The release coordinator owns that gate.

Production activation remains pending AWS administrator access, reviewed publication and live evidence.

## Classification and scope

The reviewer examined the combined implementation against base commit `1bbccc1f`. The final diff contains 50 files. The review used the code-review skill and its API specialist rubric. The plan assessment used architecture-stress-test.

| Surface | Pattern | Scope | Result |
|---|---|---|---|
| Hosted runtime | Application coordination and adapters | Standby, effects ownership and drain | PASS |
| Host deployment | Policy and Linux adapters | Journal, staging and recovery | PASS |
| Release pipeline | Driving adapter | Verified release to fixed SSM document | PASS |
| Persistence | SQLite adapter | Shared lifetime lock and schema verification | PASS |
| Release retention | Infrastructure adapter | Legacy service and both slots | PASS |
| Bootstrap | Host state machine | First conversion and recovery | PASS |

The integrated bootstrap files match reviewed component commit `05567dbbb7482147ecc2481d5b4fec60a1c7ab63`. The final host changes add private authentication readiness and background health checks. The package includes the complete bootstrap bundle.

The initial combined review covered code commit `6a8db35c752a61030410b7a841d5d5096a5a6315`. The provider follow-up preserves the legacy keyring wiring in both slot units. It adds the existing service dependency and runtime write path.

Common environment copying preserves the existing keyring variable names and values. The reviewer inspected no credential values.

The final retry correction derives a numeric deployment identity from the workflow run and attempt. Explicit reruns can retry a completed safe rollback. Duplicate delivery within one attempt returns its recorded result. An unfinished recovery still blocks another attempt.

The encoding fits the existing request schema. It accepts attempts from one through 9,999 and rejects invalid or overflowing input. Source verification continues using the original workflow context. The retry change adds no automatic model dispatch.

## Mechanical baseline

| Check | Target | Result | Evidence |
|---|---|---|---|
| Full local suite | Combined core before final additions | PASS | 5,956 passed, 18 skipped, six todo |
| Combined focused suite | Pre-keyring combined boundaries | PASS | 54 tests across seven files |
| Controller and host Python tests | Final root adapters | PASS | 23 tests |
| Bootstrap Python tests | Reviewed committed bootstrap | PASS | 19 tests |
| Pipeline client Python tests | Final release handoff | PASS | 10 tests |
| Native Linux runtime proof | Final combined source | PASS | Real processes, locks and ownership transfer |
| Native Linux installer proof | Final combined package | PASS | Real packing, stage-only installation and native SQLite |
| Lint | Final tracked source | PASS | Coordinator reported 614 files |
| Architecture decision check | Final decision index | PASS | Coordinator evidence |
| Provider follow-up wrappers | Final provider wiring | PASS | Six tests, coordinator evidence |
| Prior PR head continuous integration | Before keyring and retry fixes | PASS | Coordinator reported both Node jobs |
| Remote continuous integration | Final PR head | Pending | Required before merge |

The reviewer inspected the full-suite and final-focused logs. The reviewer also inspected both final native Linux receipts. Python component tests ran independently during review. The combined focused suite covers additions made after the full local baseline. Follow-up Python checks cover the provider wiring and explicit retry changes. The report does not claim a later full local rerun.

Local evidence is under `.runs/blue-green-combined-nov30/`. The inspected logs are `full-tests.log`, `final-focused.log` and `final-native-linux.log`. The Python wrappers are part of the focused tests. Their counts are separate evidence rather than an additional combined test total.

## Blocking findings

None remain.

## Repaired findings

| Finding | Correction | Regression evidence |
|---|---|---|
| Recovery receipt prevented retry | Retry recovery_required requests before accepting new work | Recovery retry test |
| Failed candidate replaced approved rollback pointer | Persist and restore original pointer snapshot | Previous-release preservation test |
| Descendants survived a command timeout | Terminate and reap owned process groups | Delayed mutation test |
| Drain resumed before transport shutdown finished | Retain ownership and fence admission until restoration completes | Deferred transport stop test |
| Missing inactive socket blocked owner recovery | Verify stopped units and restart the recorded slot | Reconcile state tests |
| Bootstrap retention rejected three units | Probe legacy and both slots with bounded validation | Three-unit retention test |
| Interrupted snapshot could become recovery input | Atomic synchronized files and verified hashes | Interrupted copy and truncation tests |
| Legacy stop signalled worker children | Main-process termination with no forced escalation | Child survival and stop-guard tests |
| Bootstrap preparation raced another launcher | Shared lock around launch and execution | Competing launcher test |
| Completed phase could precede durable prerequisite rename | Synchronize parent directories after replacement | Write-order test |
| Slot template omitted legacy provider keyring wiring | Preserve service ordering and the existing runtime write path | Provider unit contract test |
| Explicit Actions rerun reused a terminal failed identity | Derive an identity for each explicit attempt | Retry success and duplicate-delivery tests |

Systemd documents the distinction between mixed and control-group termination. Disabling SendSIGKILL alone does not protect children from the initial signal. The final bootstrap uses mixed mode with explicit signal settings. See the [systemd kill policy](https://www.freedesktop.org/software/systemd/man/262/systemd.kill.html).

## Boundary verification

Both slots hold shared ledger lifetime locks. Startup verifies applied migration names and digests without applying schema changes. Migration and offline restore retain exclusive locking. The global effects lock prevents simultaneous owners.

Standby rejects operational handlers. Promotion owns recovery and background work. Drain retains active work and its ownership. Timed-out drain keeps admissions fenced until transport shutdown and restoration finish. The Linux proof exercises a preserved in-flight harvest through timeout and subsequent handoff.

The controller records intent before effects and preserves the original release pointers. It drains the candidate before resuming the incumbent. Code rollback uses the same ledger. It never restores an earlier database snapshot after accepted writes.

The first-conversion path verifies immutable snapshot hashes before recovery effects. It waits for legacy shutdown without terminating worker children. It rechecks legacy quiescence after restart. Recovery drains or stops both slots before restarting legacy code.

Private candidate checks verify HTTP identity and unauthenticated API denial before promotion. Public acceptance checks verify slot identity and scoped authorization. A temporary viewer credential tests foreign-project denial and dispatch denial. Cleanup revokes it.

Health checks require working server and Git components. They also require healthy network and Slack components.

The gateway update changes the origin service and login-admission target in one document replacement. Authentication middleware and TLS configuration remain intact. Runtime credentials stay in host environment and secret files.

The release workflow waits for source CI before assuming the deployment role. The role invokes one fixed SSM document on one instance. Parameters accept release identity fields. The client validates fixed receipt fields and excludes raw provider output.

Prerelease versioning replaces the manually pinned release-as setting. This uses the supported Release Please strategy. See the [official versioning documentation](https://github.com/googleapis/release-please/blob/main/docs/customizing.md).

## Gate coverage and limits

The added regressions cover the reproduced defects. No unresolved coverage hole remains for those findings.

The native installer proof uses an isolated release root without a production service. It proves package contents and installer behavior. Unit regressions exercise multi-service discovery. These checks do not establish production SSM connectivity or authorize first conversion.

The bootstrap tests execute no production systemd or Docker changes. Source review does not establish AWS administrator provisioning. A successful first normal Actions deployment receipt remains required acceptance evidence.

The [plan assessment](../blue-green/plan-stress-test.md) is APPROVE. David retains code merge and release approval. RSU remains outside this work.

The reviewer wrote only review documents. The reviewer made no source edits or production changes. The review invoked no models and accessed no RSU files.
