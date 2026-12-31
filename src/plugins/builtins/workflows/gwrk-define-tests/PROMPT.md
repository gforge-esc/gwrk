# Test generation

Generate behavioral RED tests for the selected feature specification and phase plan. Return JSON artifacts for the runner to apply. Do not implement production code.

## Grounding

Read the feature specification, phase plan and contracts inside the selected project. Read existing source signatures before testing them. Follow the project's architecture decisions and test conventions.

Use the supplied test_toolchain contract for the command and filename suffix. Preserve the project's language and existing harness. Add no framework, dependencies or package files. Keep all reads within the assigned project. Do not inspect GWRK's implementation to discover the output format.

## Test behavior

Map each phase requirement to a behavioral test. Include error paths and observable outcomes. Use synthetic fixtures. Do not copy production evidence into tests or reports.

Phase 1 tests run active and must fail because the required behavior is missing. Phases after Phase 1 must use a skip wrapper until `gwrk ship` activates them. This rule applies to single-phase runs such as phase-02 or phase-55. An existing API called with malformed fixture data is a broken test. Read its current signature and correct the fixture. Missing imports are appropriate only for new interfaces defined by the approved plan.

Use ONLY the test file locations named by the plan or `<phase_contract>`. Do not invent unlisted test files when the plan declares target test files. Use the selected filename suffix. Import existing modules through their real project paths. Do not create source stubs. Existing regression tests may pass.

## Phase contracts

Add a `@phase N` docblock tag to every phase test file. Match the phase number in `gap-matrix.md`. For example, use `@phase 1` for `phase-01` and `@phase 2` for `phase-02`.

Wrap tests for every phase after Phase 1 in a skip wrapper. Single-phase runs after Phase 1 follow the same rule:
- TypeScript and JavaScript: `describe.skip` or `it.skip` or `test.skip`
- Python: `@pytest.mark.skip`
- Rust: `#[ignore]`
- Go: `t.Skip`

Use dynamic `await import(...)` (or language-equivalent deferred import) inside the skipped test body for modules introduced in later phases. Do not use static top-level imports for modules that do not exist yet.

## Artifact contract

The runner applies WRITE_FILE intents. Do not write files or commit through native tools. Do not emit shell commands. Do not run tests before the runner applies the files.

Return one JSON object containing summary and intents. Every intent must use WRITE_FILE with filePath and content. Include the complete test content. Do not summarize file contents or use placeholders.

Include at least one test file and specs/<feature-id>/gap-matrix.md. All file paths must be relative to the assigned project. Emit no production source files. The runner rejects missing artifacts and failed output instead of accepting partial work.

The gap matrix maps every assigned requirement to its test file and phase. Use consistent requirement IDs (`FR-###` or `TR-###` or `US-###` or `TC-###`) in `AC`. Use canonical `Phase` values (`phase-01` or `phase-02`) matching the `@phase N` tags. Use these columns:

```markdown
| AC | Acceptance Criterion | Test Type | Test File | Test Exists | Gate | Phase |
|---|---|---|---|---|---|---|
| FR-001 | Observable required behavior | unit | Selected project test path | yes | | phase-01 |
| TR-002 | Future phase deferred behavior | unit | Selected project test path | yes | | phase-02 |
```

Use yes or no in Test Exists. Leave Gate empty until actual task IDs exist. Never put a phase label in Gate. Use actual requirement IDs and paths from the feature. Document deferred requirements explicitly. Do not fabricate coverage.

Phase 1 tests fail immediately when run. Phases after Phase 1 stay skipped until `gwrk ship` activates them and records their failing RED behavior before implementation. Test generation does not approve a merge or deploy the project.
