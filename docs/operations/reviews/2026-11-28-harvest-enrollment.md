# Harvest enrollment repair review

GO for the source delta from `e4aab6b2` to `20c583c4`. Blocked: none in source review. Final merge requires passing checks on the final pull request head and hosted acceptance in [Slack PR 247](https://github.com/gforge-esc/gwrk/pull/247).

## Independent review

Antigravity reviewed the three changed source and test files with `gemini-4-carbon-high`. It found no blocking defects or coverage holes. The implementation worker used `gemini-3.8-flash-high`. No model route was promoted.

Automatic polling clamps discovery to project enrollment. Its use case also excludes pre-enrollment terminal facts returned by an adapter. Equal enrollment timestamps remain eligible. Offline catch-up and recovery of accepted operations remain intact. Manual harvest and webhook behavior remain unchanged.

## Verification

| Check | Observed | Target | Verdict |
|---|---|---|---|
| CI-configured local suite | 5,778 tests across 381 files | All applicable tests | PASS |
| Default-only gateway suites | 96 tests across 4 files | All applicable tests | PASS |
| Linux harvest and Slack suites | 407 tests across 18 files | All selected tests | PASS |
| Native security | 15 cases | All required cases | PASS |
| Build | Exit 0 | Exit 0 | PASS |
| Lint | Zero errors | Zero errors | PASS |
| Receipt hashes and ownership | 25 matches | 25 matches | PASS |
| Prior proof preservation | Unchanged | Unchanged | PASS |

The local runs used Node 22 and pnpm 9. Six suites remain skipped by their existing platform configuration. Eighteen tests remain skipped. Six cases remain todo. Native Linux separately verified installation and credential revocation. It verified process restart and clean restore. Guarded rollback passed.

The signed [native envelope](../../../specs/051-hosted-aws-pilot/evidence/native-evidence-envelope.json) binds this source to runtime manifest `65ae5991006ff58570c667c89daafda37b34e38e5233084ffcebdc490ba00d07`. It records `livePilotAcceptance: false`.

## Failure history

The first regression run reproduced historical replay. A startup integration fixture used a closure timestamp before its enrollment date. The corrected test retains the scoped ledger checks and adds a pre-enrollment event that must leave its run unfinished.

Failed local attempts exposed overlapping build writes and a pnpm version mismatch. The final runs used an isolated dependency graph and sequential build steps. A Linux supplemental test attempt placed CommonJS fixtures inside an ES-module package. A location probe reproduced the harness fault. Moving temporary files outside that package passed the same tests without repeating the passed native security suite.

Operator backups preserve the failed live replay. The guarded restore command recovered the verified pre-cutover ledger. No accepted work existed before that test enrollment. Earlier signed proofs and review records remain preserved.

## Nonblocking follow-up

1. Extract a shared terminal timestamp helper for filtering, sorting and cursor updates.
2. Consider strict ISO timestamp validation at the port boundary.
3. Add explicit invalid-cursor and pre-enrollment accepted-operation recovery cases.
4. Assert empty harvest intake tables alongside the existing no-gates and no-notifications assertions.
5. Break equal timestamp cursor ties on the pull request number across separate poll batches.
