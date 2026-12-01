# Gateway provider recovery

The beta.8 attempt rolled back to beta.6 after gateway verification failed. Blocked: the routing-format repair needs passing CI and David's merge and release approval. Codex owns recovery and receipts.

## Finding

Traefik ignores `.json` routing files in its watched directory. The bootstrap wrote `dynamic.json` and renamed the original YAML file away. The native gateway regression reproduces a 404 with that filename. Identical bytes under a YAML filename produce the expected route.

The corrected target is `deployment.yaml`. It remains distinct from the original `dynamic.yaml`. Its JSON serialization is valid YAML. The controller rejects other suffixes before deployment effects. The bootstrap also rejects a target equal to the original file.

The real-container proof uses the production Traefik image and reads the actual bootstrap target. It invokes the real controller switch. It verifies atomic origin and admission switching with authentication denials and security headers preserved. Existing source and gateway authentication gates remain required.

## Preserved state

The beta.8 receipt records terminal `rolled_back`. Both slots stopped before beta.6 resumed. Current and previous pointers returned to their original targets. Recovery did not restore the database. Any writes accepted while beta.8 owned effects remain in the shared ledger.

Keep the failed bootstrap disabled. Preserve its request, journal, receipt, snapshots, logs and quiescent database backup. That backup is forensic evidence and cannot replace the live ledger.

## Rearm gate

1. Verify the corrected publication, source CI and helper provenance. Verify the failed beta.8 identity and terminal rollback. Require an inactive bootstrap service, inactive slot processes, inactive reconciliation timer and no normal deployment journal or active-slot record.
2. Under the deployment lock, verify beta.6's canonical running release and public authorization denials. Verify both release pointers and restored unit and gateway bytes against the original snapshot hashes. Require the new `deployment.yaml` path to be absent, including no dangling symlink.
3. Save the existing `/etc/gwrk/deploy.json` alongside the failed-attempt evidence. Require its full content to equal the previous approved configuration. Its gateway target must be `/opt/gwrk/gateway/traefik/dynamic.json`.
4. Atomically archive the complete old journal root on the same filesystem. Require an absent root-owned private destination. Synchronize both parent directories. Preserve every old identity.
5. While retaining the deployment lock, atomically update only the operator configuration's `gatewayFile` to `/opt/gwrk/gateway/traefik/deployment.yaml`. Keep root ownership and private permissions. Synchronize its parent directory. Record both configuration digests.
6. Release the lock. Launch the corrected systemd-owned bootstrap with a fresh request and journal. Its existing strict configuration check must match the corrected configuration. Never edit the failed beta.8 identity or reuse its request for another release.

A failed verification stops the transition. An incomplete recovery cannot authorize archival or a configuration change. The configuration update changes the routing-file location only. It does not change authentication, TLS, DNS, ports or project permissions.

## Completion

Require successful bootstrap acceptance, then a full normal Actions deployment with a separate receipt. Rerun only the failed deployment job in the corrected release's original workflow. Complete live Google login, logout, session revocation and scoped API checks. Publication alone does not establish deployed readiness.
