# Bootstrap packaging review

GO for the installer and recovery correction. Blocked: final PR CI, merge approval, corrected publication and live acceptance. Codex owns implementation. A separate Codex worker performed the independent review without editing source.

## Scope

The installer accepts the exact packaged blue-green README. The package declares that file. The native proof includes tracked deployment files and passes its resulting archive through the real installer. Recovery enumerates installed unit files once and checks exact names before disabling units.

The change preserves checksum verification, retention, disk preflight and release pointers. It leaves ownership transfer, API authentication and the shared database unchanged.

## Evidence

| Check | Result |
|---|---|
| Native packaging regression before fix | RED, published unexpected-path error reproduced |
| Native installer after fix | PASS, Linux ARM64 with Node 22 |
| Valid-checksum unapproved sibling | PASS, rejected before extraction |
| Missing-checksum rejection | PASS |
| Active and rollback pointers | PASS, preserved |
| Installed inventory and native SQLite | PASS |
| Bootstrap regression before fix | RED, absent-unit recovery failed |
| Bootstrap suite | PASS, 20 Python tests |
| Focused workflow suite | PASS, 6 Vitest tests |
| Build and lint | PASS |
| Independent diff check | PASS |
| Final PR CI | Pending |

The independent reviewer inspected both native failure and success logs and separately ran all 20 bootstrap tests. No blocking code findings remain. The native package negative case proves that accepting README does not permit an arbitrary sibling document.

## Production boundary

Beta.6 remains active. Neither slot started during the failed beta.7 conversion. The failed bootstrap service is disabled. Its request, journal, receipt and hashed snapshot remain intact.

The [recovery procedure](../blue-green/bootstrap-recovery-2026-11-30.md) requires terminal rollback against the original identity before archival and a fresh attempt. Publication and source review do not prove live deployment. The corrected release still needs bootstrap acceptance, a normal Actions deployment and live authentication checks.
