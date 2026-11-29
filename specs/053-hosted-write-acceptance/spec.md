# Hosted write acceptance

Verify hosted delivery through signed pull requests and durable Slack harvest receipts. Blocked: none in fixture definition. Live proof remains separate from source verification.

## Initial operation

The first implementation phase writes one receipt under this feature directory. Its gate checks exact content and excludes unrelated tracked artifacts. GitHub must verify the worker commit signature. The operator records any assistance without changing failed durable rows manually.

## Published release

A second phase runs as a fresh dispatch after canonical package installation and trunk synchronization. It writes a new receipt while preserving the first. Its gate checks the installed CLI version against the project package. Required CI and review must pass. After merge, the durable harvest must deliver one receipt to the authorized Slack destination without per-run manual repair.

Both phases use isolated worktrees and at most two implementation iterations. Production household evidence and private source records remain outside this fixture.
