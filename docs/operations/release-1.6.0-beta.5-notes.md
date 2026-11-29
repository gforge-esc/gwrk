# Release 1.6.0-beta.5

Beta.5 rejects incomplete native Antigravity turns that report print_timeout. Blocked: release approval and final verification. The release owner preserves the beta.4 deployment until cutover approval.

## Failure contract

A native CLI can exit zero and report status SUCCESS after its configured print timeout. Its result includes finished_reason print_timeout. Beta.4 ignored that reason and could report ontology completion without the requested deliverable.

The adapter now normalizes this result to failure with a nonzero exit. It records timedOut and preserves the raw exit code and diagnostic output. Empty and partial responses both fail. A later success payload cannot erase the earlier timeout.

Workflow recovery cannot treat a timed-out run as successful because partial artifacts exist. An earlier structured-output retry failure also cannot override the timeout. Existing non-timeout native success and structured-output recovery retain their behavior.

## Verification

Four regression cases failed before the correction while 38 existing cases passed. After the correction, 50 focused tests pass across the adapter and workflow runtime. These include ontology dispatch checks. Build and lint pass. Required Node 20 and Node 22 CI passed on the original fix head.

Independent source review and final release-candidate checks remain separate gates. No model promotion follows from these tests. They verify the completion contract with synthetic events.

## Publication and deployment

The target tag is cli-v1.6.0-beta.5. Release-please owns the published manifest and changelog. Existing beta.4 tags and assets remain unchanged.

Before deployment, verify the published archive and manifest against the approved release commit. Run mandatory retention and disk preflight. Protect the active beta.4 release and its rollback. Wait for active jobs to finish before stopping the service or changing its canonical release pointer.

After activation, verify the installed version and scoped API authorization. Check browser login and logout. Run live guide navigation checks. Prove that a synthetic print-timeout event fails through the installed adapter and workflow boundary. A provider success string alone does not establish task acceptance.

## Consumer entry points

Agents start with the [Consumer-Agent Guide](../site/agent-guide.md). People start with the [portal and guides](https://gwrk.gforge.ai). Companion backends and framework packs remain in [gwrk-plugins](https://github.com/gforge-esc/gwrk-plugins).
