# Hosted write acceptance plan

Run one operation on the enrolled gwrk project. Blocked: fixture baseline approval.

## Phase 1

Create `result.txt` in this feature directory with one line containing `gwrk hosted write acceptance`. Leave application source and configuration outside this feature as found.

### Done When

Run `bash specs/053-hosted-write-acceptance/gates/phase-01.sh`. The gate must exit zero.
