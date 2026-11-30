# Release 1.6.0-beta.6

Beta.6 prepares the reviewed consumer integration corrections from PR 270. Publication and deployment await David's final approval. RSU remains paused until the corrected release passes its consumer checks.

## Consumer behavior

| Area | Corrected behavior |
|---|---|
| Ship | Preserve the enrolled trunk and feature namespace |
| Source | Require the approved source commit and feature specification |
| Harvest | Validate the configured namespace and project scope |
| Privacy | Filter metadata-only notices before storage and delivery |
| Review | Select review independently and preserve qualified routes |
| Tests | Use the declared harness through test generation and task gates |

Native ship separates the starting source from the pull request target. It preserves other worktrees and leaves merges to the human owner. Explicit backend selection cannot silently change before dispatch.

The consumer registry persists branchPrefix and notificationPolicy. Reenrollment preserves identity and aliases. Initialization still makes no inference calls and does not assess conformance.

Metadata-only notifications omit learning summaries and blocks. Gate failures omit raw errors. Delivery rechecks the policy after reconciliation. Existing receipt keys preserve retry deduplication.

Test generation uses one WRITE_FILE contract. The runner validates the entire artifact batch before applying files. Timeouts and failed output cannot establish completion. Node .mjs tests map to task gates without adding a framework or undeclared linter.

The release also preserves explicit numbered feature IDs and reports incomplete plans truthfully. Rendered plans use consumer identity and valid architecture links. Specification prompts require no missing external scripts. Definition commits preserve unrelated staged work.

## Evidence

The functional source passed independent review. Both Linux CI jobs passed 5,855 tests on Node 20 and Node 22. Each reported seven skipped tests and six todo cases. The exact source PR head is e7a7dd22b52f77783fa78f35c4dd43d1e4ad547a.

A bounded native Antigravity check generated tests and a coverage matrix in a synthetic Node project. The requested and observed Flash model matched. One valid task gate executed the generated test. Both failed on the intended assertion. Source stayed unchanged. Credit spending was disabled. This check promotes no model.

The initial full-suite failure and first incomplete native attempt remain preserved. Added regressions reproduced their defects before repair. See the [independent consumer integration review](reviews/2026-11-30-consumer-integration.md).

## Migration and recovery

Migration 021 adds consumer policy storage. Historical enrollment remains supported during upgrade. Explicit policy requests fail before mutation when their storage migration is absent.

Once migration 021 is applied, the rollback guard blocks beta.5 because its migration inventory lacks that change. Preserve the beta.5 release and a verified pre-upgrade database backup. Recovery to beta.5 requires an approved offline restore of the matching database. Never bypass the rollback guard or silently discard newer work.

The release installer must run automatic retention and disk preflight. Protect the active beta.5 release and its beta.4 rollback during preparation. Preserve the verified pre-upgrade backup before activation. Preparation does not change the live service.

## Approval sequence

1. Verify the final release candidate CI and isolated native Linux package evidence.
2. Get David's approval for the main merge and release publication sequence.
3. Require passing CI on the generated release metadata PR before publication.
4. Verify the published source and every asset digest before installation.
5. Confirm idle hosted jobs and preserve the pre-upgrade backup.
6. Install through retention and disk guards without bypasses.
7. Verify installed native contracts and scoped API access.
8. Verify Google login, logout and guide navigation after activation.
9. Apply the corrected local consumer policies and verify RSU acceptance before resuming its jobs.

## Entry points

Agents start with the [Consumer-Agent Guide](../site/agent-guide.md). People start with the [portal](https://gwrk.gforge.ai). External adapters and framework packs remain in [gwrk-plugins](https://github.com/gforge-esc/gwrk-plugins).
