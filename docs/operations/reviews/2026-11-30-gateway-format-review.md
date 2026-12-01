# Gateway format review

GO for the routing-format fix and recovery plan. Blocked: final-head CI, retained merge and release approval, then live acceptance. Codex owns delivery. A separate Codex worker reviewed the implementation and procedure without editing either.

## Finding

The directory file provider ignores `.json` files. The original bootstrap wrote that suffix and removed its original YAML file. Structural configuration tests passed while the real gateway had no loaded route. The [Traefik contract](https://doc.traefik.io/traefik/providers/file/) specifies YAML or TOML.

The fix uses `deployment.yaml` with JSON serialization. It keeps the original `dynamic.yaml` separate. Controller initialization rejects unsupported suffixes. Fresh bootstrap rejects the original filename and any existing or dangling generated target before bundle installation. Existing-request replay remains available.

## Verification

| Check | Result |
|---|---|
| Pinned Traefik `.json` fixture | RED, authorized route returned 404 |
| Identical bytes under `.yaml` | PASS, blue route returned 200 |
| Baseline production configuration and real switch | RED, green route did not load |
| Corrected production configuration and real switch | PASS, green route and admission switched |
| Admission denial | PASS, 403 before and after switch |
| Authentication denial | PASS, 401 before and after switch |
| Authorized route | PASS, 200 on selected slot |
| Security configuration comparison | PASS, only two port changes |
| Host and controller tests | PASS, 25 Python tests |
| Bootstrap tests | PASS, 22 Python tests |
| Existing file and dangling target preservation | PASS |
| Build and lint | PASS |
| Required final-head CI | Required before merge |

The proof runs the production Traefik image. It reads the actual bootstrap target and calls the actual controller switch. Only a random localhost port is published. Test backends remain private. Cleanup removes only owned resources. Required Node 22 CI runs this proof.

The independent reviewer inspected native failure and success evidence and separately ran both Python suites. No blocking code findings remain.

## Recovery

The [gateway recovery procedure](../blue-green/gateway-provider-recovery-2026-11-30.md) requires terminal beta.8 rollback, beta.6 health, inactive slots, matching snapshot hashes and an absent new target. It preserves the entire old journal and original operator configuration. Under the deployment lock it changes only the routing-file location. It cannot restore a database backup or retarget an old identity.

The independent reviewer approved this procedure. Source review and publication do not establish deployment readiness. The corrected bootstrap, normal Actions deployment and live authentication checks remain required.
