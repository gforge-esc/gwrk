# Hosted write acceptance plan

Run one operation on the enrolled gwrk project. Blocked: fixture baseline approval.

## Phase 1

Create `result.txt` in this feature directory with one line containing `gwrk hosted write acceptance`. Leave application source and configuration outside this feature as found.

### Done When

Run `bash specs/053-hosted-write-acceptance/gates/phase-01.sh`. The gate must exit zero.


## Phase 2

Show one fresh unattended dispatch on the published release. Create `post-release-result.txt` with one line containing `gwrk hosted unattended acceptance`. Preserve the Phase 1 receipt and all source outside this feature. Leave the authored gates and package metadata unchanged.

### Done When

Run `bash specs/053-hosted-write-acceptance/gates/phase-02.sh`. The gate must exit zero. The installed CLI version must match the project package version. The original receipt content must remain unchanged. The worker must open a GitHub-verified pull request and clear required CI. After merge, the durable harvest must deliver one receipt to the authorized Slack destination.

This phase runs only after canonical release installation and trunk synchronization. It does not reuse the operator-assisted PR-stage recovery as its success evidence.
