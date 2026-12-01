# Bootstrap recovery

Recover the failed beta.7 conversion before starting the corrected release. Blocked: the corrected release needs passing CI and David's merge and release approval. Codex owns execution and receipts.

## Evidence

The beta.7 installer rejected `package/deploy/blue-green/README.md`. npm included that file in the published archive. The native proof had omitted it from its build context. A supervised stage-only diagnostic reproduced the error with both release pointers unchanged.

Recovery then failed because filtered `systemctl list-unit-files` returns exit 1 when no unit matches. The new slot units and reconciliation timer did not exist. Beta.6 stayed active throughout. No slot started and no database restore occurred.

The corrected native proof includes tracked deployment files. It verifies README inclusion and stages that archive through the real installer. A valid-checksum archive containing an unapproved sibling still fails before extraction. Recovery tests cover both absent units and installed slots.

## Recovery gate

1. Verify the corrected published archive, source commit, checksum and required source CI. Stage its trusted helper outside the existing journal directory. Keep the failed bootstrap service disabled.
2. Acquire the deployment lock. Verify the original beta.7 request identity, phase `stage`, empty completed-phase list and receipt state `recovery_required`. Verify that no normal deployment journal or active-slot record exists. Release the lock before invoking the helper, which acquires it itself.
3. Run the corrected helper's `run` command against the original request. The recovery path must record terminal `rolled_back`. It must not stage a candidate or restore the database.
4. Reacquire the deployment lock and keep it through archival. Verify the bootstrap service is inactive. Verify both slot units are inactive with MainPID 0. Verify beta.6 remains active and passes public identity and authentication-denial probes. Verify current and previous pointers against the original snapshot. Verify the restored legacy unit and gateway files against the snapshot hashes. Verify no normal journal or active-slot record exists.
5. Atomically rename the complete journal directory to a new root-owned archive directory on the same filesystem. Require an absent destination. Preserve the request, journal, receipt, diagnostics and hashed snapshot. Synchronize both parent directories. Record the archive location in the local operator receipt. Keep every old JSON identity unchanged.
6. Release the lock. Create the fresh journal directory with mode 0700. Stage the corrected official assets there. Launch its systemd-owned bootstrap with its new release identity. The launcher must take the deployment lock and save a fresh request and snapshot.

Any failed verification stops the transition. Preserve the existing service, journal and ledger for inspection. An incomplete or unresolved recovery cannot authorize archival.

## Acceptance

The bootstrap receipt proves conversion. A separate successful Actions deployment must prove the normal blue/green cycle. Rerun only the failed deployment job in its original release workflow. Its explicit attempt number provides a new deployment identity. Preserve the workflow request and receipt.

Verify live Google login, logout, session revocation and scoped API access after the normal deployment. Verify exactly one background-effects owner and the reconciliation timer. Confirm that retention still protects the active and rollback releases. No later main promotion may overtake this release before its deployment qualifies.

Published beta.7 assets remain unchanged. The corrected release carries the installer fix. Its helper performs recovery against the preserved beta.7 identity before starting the new conversion.
