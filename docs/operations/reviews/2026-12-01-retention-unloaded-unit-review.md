# Independent retention adapter review

GO for source commit `ca1eb19ac2f7c8f97755869e37b068028c9efdcf`. No blocking findings remain. Final source CI and release approval remain pending.

## Scope

The runtime change replaces `GetUnit` with `LoadUnit` inside the systemd driven adapter. It preserves the retention port and domain policy. Environment resolution, timeout bounds and failure handling remain unchanged. The reviewed worktree was clean at this commit.

Systemd documents that `GetUnit` fails for an unloaded unit. `LoadUnit` loads its definition from disk. Activation uses a separate method. [Systemd D-Bus interface](https://www.freedesktop.org/software/systemd/man/256/org.freedesktop.systemd1.html).

The regression invokes the real adapter through controlled transport executables. It rejects the old method and checks the returned environment paths. The initial generated-script escaping error was corrected before recording the valid RED and GREEN evidence.

The native Linux proof creates an isolated inactive service and waits for its definition to become unloaded. Five discovery iterations verify environment precedence, unset variables and paths containing spaces. They verify that discovery preserves configured paths and never starts the target service. Cleanup removes the owned fixtures. CI runs this proof with the Node 22 build binary.

## Evidence

| Check | Result | Evidence |
|---|---|---|
| Adapter regression against GetUnit | Expected failure | Worktree `.runs/retention-load-unit-dec1/red.log` |
| Build and scoped lint | Pass | Worktree `.runs/retention-load-unit-dec1/green.log` |
| Scoped regression batch | 53 passed | Worktree `.runs/retention-load-unit-dec1/green.log` |
| Native systemd fixture | Five iterations passed | Root `.runs/retention-load-unit-dec1/native-host-proof.json` |
| Incumbent and slot discovery | Pass with states unchanged | Root `.runs/retention-load-unit-dec1/actual-slots-discovery.json` |
| Independent diff check | Pass | Reviewer ran `git diff --check` |

The reviewer inspected these recorded checks and ran no heavy tests or production commands. The native receipt matches the reviewed local bytes.

- Built adapter SHA256 `3da5fdd4ad0a43a3793f6309d65af6d56b519969ab0f65118d9938966ef206c0`.
- Native proof SHA256 `2419e76f0c8b59bfaa94de0360fd19f89b5aa26c48189c527c68205e4784981a`.

The recorded incumbent discovery identifies beta6 and eleven configured paths. It protects the database through its configured parent path. The incumbent remains active and both slots remain inactive with zero MainPID.

## Archive guard

GO for `archive9-terminal-attempt.py` with SHA256 `2b916cfc50d0b232b4e2d77be4ebaa2f237bd54c112298273a036e916a795f34`.

The first draft reused the beta8 destination. The corrected guard derives its destination from the original beta9 attempt ID. It requires an absent destination and archives the entire journal under the deployment lock. The rename stays on one filesystem and syncs both parent directories.

The guard binds beta9 source `cae6d9f2f56c25ab4cd3a044e8c49a9cc82f8f3a` and attempt `465938109760001`. It requires terminal `rolled_back`, phase `stage` and an empty completed-phase list. It verifies snapshot hashes and release pointers. It requires canonical active beta6 and inactive slots. Bootstrap must be disabled and inactive. The reconciliation timer must be inactive. Public authentication checks must deny access. It preserves the YAML operator configuration bytes and performs no database restoration or request identity edits.

The parent operator reported successful guard execution after review. This reviewer performed no production action.
