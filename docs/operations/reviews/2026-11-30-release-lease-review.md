# Release lease review

GO for the lease-acquisition race fix. Blocked: updated final-head CI and David's final release approval. Codex owns delivery. A separate Codex worker reviewed the code and evidence without editing them.

## Defect

Beta.9 candidate CI failed the kernel exclusion test with a lease-acquisition timeout. The helper awaited parent descriptor closure before registering child-process listeners. A fast contending child could exit during that wait. Its exit event was lost, so the expected busy result became a timeout.

The new regression emits the contention exit during descriptor closure. It fails the original code deterministically. Additional cases cover an early successful handshake and an early spawn error.

## Fix

Register exit, error and handshake listeners before yielding. Await descriptor closure and acquisition together. Preserve the five-second deadline, kernel flock, symlink protection and contention exit code. The release callback still closes the helper's input and waits for exit.

| Check | Result |
|---|---|
| Lost-exit regression before fix | RED, acquisition timeout |
| Scoped tests after fix | PASS, 31 |
| Linux-only tests on macOS | Two skipped |
| Real Linux Node 22 lease cycles | PASS, 30 |
| Build and lint | PASS |
| Independent review | GO |
| Final-head CI | Required before release approval |

The native proof exercises real exclusion, release and reacquisition without network access. The new tests change no production timeout or lock rule. The independent reviewer inspected the implementation and recorded evidence. No blocking findings remain.

This fix is part of the beta.9 release candidate alongside the reviewed routing-format correction. It has not changed the live beta.6 service or authorized publication. Existing recovery and live acceptance gates still apply.
