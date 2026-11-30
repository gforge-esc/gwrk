# Release 1.6.0-beta.5

Beta.5 is published and verified on the AWS pilot. It rejects incomplete native Antigravity turns that report print_timeout. Blocked: none for the verified GWRK project.

## Failure contract

A native CLI can exit zero and report status SUCCESS after its configured print timeout. Its result includes finished_reason print_timeout. Beta.4 ignored that reason and could report ontology completion without the requested deliverable.

The adapter now normalizes this result to failure with a nonzero exit. It records timedOut and preserves the raw exit code and diagnostic output. Empty and partial responses both fail. A later success payload cannot erase the earlier timeout.

Workflow recovery cannot treat a timed-out run as successful because partial artifacts exist. An earlier structured-output retry failure also cannot override the timeout. Existing non-timeout native success and structured-output recovery retain their behavior.

## Verification

Four regression cases failed before the correction while 38 existing cases passed. After the correction, 50 focused tests pass across the adapter and workflow runtime. These include ontology dispatch checks. Build and lint pass. Required Node 20 and Node 22 CI passed on the original fix head.

Independent native Flash review returned GO with no blocking findings. The fix, combined candidate and release PR passed required Node 20 and Node 22 CI. No model promotion follows from these tests.

## Publication and deployment

The published tag is [cli-v1.6.0-beta.5](https://github.com/gforge-esc/gwrk/releases/tag/cli-v1.6.0-beta.5). Its source is e67fda795641d6ecdc1c9efac8fd0dff2dcce0c4. Existing beta.4 tags and assets remain unchanged.

All nine archive and provenance checks passed. Mandatory retention and disk preflight passed before installation. The runner was idle at cutover. Its project identities were preserved. The previous beta.4 release remains available for rollback.

Installed native Linux checks reject empty and partial timeout results. The normal-completion control passes. All 17 API and service checks passed. Google login and logout passed in Chrome. The ended session could not access the browser API. All 12 live guide cases passed. Both temporary API test credentials were revoked and removed.

The local CLI and hosted runner report 1.6.0-beta.5. Main and develop contain the released source. The final [published-main CI](https://github.com/gforge-esc/gwrk/actions/runs/46328154703) passed on Node 20 and Node 22. A provider success string alone does not establish task acceptance.

## Consumer entry points

Agents start with the [Consumer-Agent Guide](../site/agent-guide.md). People start with the [portal and guides](https://gwrk.gforge.ai). Companion backends and framework packs remain in [gwrk-plugins](https://github.com/gforge-esc/gwrk-plugins).
