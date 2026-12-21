/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const release = parse(readFileSync(".github/workflows/release.yml", "utf8"));
const bootstrap = JSON.parse(
  readFileSync("deploy/blue-green/aws/bootstrap.json", "utf8"),
);

describe("pipeline-owned production deployment", () => {
  it("runs the inactive-unit proof on native systemd with the exact Node 22 binary", () => {
    const ci = parse(readFileSync(".github/workflows/ci.yml", "utf8"));
    const proof = ci.jobs.ci.steps.find(
      (step: { name: string }) =>
        step.name === "Inactive systemd unit retention proof on native Linux",
    );
    expect(proof.if).toBe("matrix.node-version == 22");
    expect(proof.run).toBe(
      'sudo "$(command -v node)" tests/blue-green/native-systemd-retention-proof.mjs',
    );
  });

  it("lets release-please advance beta versions without an operator pin", () => {
    const config = JSON.parse(
      readFileSync(".release-please-config.json", "utf8"),
    ).packages["."];
    expect(config["release-as"]).toBeUndefined();
    expect(config.versioning).toBe("prerelease");
    expect(config.prerelease).toBe(true);
    expect(config["prerelease-type"]).toBe("beta");
  });
  it("runs host rollback and subprocess ownership regressions", () => {
    const result = spawnSync(
      "python3",
      [
        "-B",
        "-m",
        "unittest",
        "discover",
        "-s",
        "tests/blue-green",
        "-p",
        "test_*.py",
      ],
      { encoding: "utf8" },
    );
    expect(result.status, result.stderr).toBe(0);
  });
  it("runs client rejection, source CI, receipt and bounded polling policies", () => {
    const result = spawnSync(
      "python3",
      ["scripts/release/deploy-client.test.py"],
      { encoding: "utf8" },
    );
    expect(result.status, result.stderr).toBe(0);
  });
  it("hands off in the release workflow after publishing and gates AWS on source CI", () => {
    expect(release.on).toEqual({ push: { branches: ["main"] } });
    expect(release.jobs.release.outputs).toEqual({
      release_created: "${{ steps.release.outputs.release_created }}",
      tag: "${{ steps.release.outputs.tag_name }}",
      source_commit: "${{ steps.identity.outputs.source_commit }}",
    });
    const deploy = release.jobs.deploy;
    expect(deploy.needs).toBe("release");
    expect(deploy.if).toBe("needs.release.outputs.release_created == 'true'");
    expect(deploy.environment).toBe("gwrk-production");
    expect(deploy.concurrency).toEqual({
      group: "gwrk-production-deployment",
      "cancel-in-progress": false,
    });
    expect(deploy.permissions).toEqual({
      contents: "read",
      actions: "read",
      "id-token": "write",
    });
    const steps = deploy.steps;
    const preflight = steps.findIndex((step: { run?: string }) =>
      step.run?.includes("deploy-client.py preflight"),
    );
    const credentials = steps.findIndex((step: { uses?: string }) =>
      step.uses?.startsWith("aws-actions/configure-aws-credentials@"),
    );
    const dispatch = steps.findIndex((step: { run?: string }) =>
      step.run?.includes("deploy-client.py deploy"),
    );
    expect(preflight).toBeGreaterThan(0);
    expect(credentials).toBeGreaterThan(preflight);
    expect(dispatch).toBeGreaterThan(credentials);
    expect(steps.at(-1).if).toBe("always()");
    expect(steps.at(-1).uses).toBe("actions/upload-artifact@v4");
    for (const step of steps) expect(step.run ?? "").not.toContain("${{");
  });
  it("promotes only a successfully deployed release to Latest", () => {
    const upload = release.jobs.release.steps.find(
      (step: { name: string }) => step.name === "Upload Linux release assets",
    );
    expect(upload.run).toContain(
      'gh release edit "$tag" --prerelease --latest=false',
    );
    const publish = release.jobs["publish-latest"];
    expect(publish.needs).toEqual(["release", "deploy"]);
    expect(publish.if).toContain("needs.deploy.result == 'success'");
    expect(publish.permissions).toEqual({ contents: "write" });
    expect(publish.steps[0].run).toContain(
      '[[ "$current" != "$SOURCE_COMMIT" ]]',
    );
    expect(publish.steps[0].run).toContain(
      'gh release edit "$RELEASE_TAG" --prerelease=false --latest',
    );
  });
  it("limits OIDC and SendCommand to the approved environment, document and instance", () => {
    const role = bootstrap.Resources.GitHubDeployRole.Properties;
    expect(
      role.AssumeRolePolicyDocument.Statement[0].Condition.StringEquals,
    ).toEqual({
      "token.actions.githubusercontent.com:aud": "sts.amazonaws.com",
      "token.actions.githubusercontent.com:sub":
        "repo:gforge-esc/gwrk:environment:gwrk-production",
    });
    const statements = role.Policies[0].PolicyDocument.Statement;
    expect(
      statements.find(
        (statement: { Action: string }) =>
          statement.Action === "ssm:SendCommand",
      ).Resource,
    ).toEqual([
      "arn:aws:ssm:us-east-2:469351852979:document/GwrkDeployRelease",
      "arn:aws:ec2:us-east-2:469351852979:instance/i-0e1e1453967c7c1c8",
    ]);
    expect(
      statements.map((statement: { Action: string }) => statement.Action),
    ).toEqual(["ssm:SendCommand", "ssm:GetCommandInvocation"]);
    expect(JSON.stringify(role)).not.toContain("AWS-RunShellScript");
    const document = bootstrap.Resources.DeployDocument.Properties.Content;
    expect(Object.keys(document.parameters)).toEqual([
      "releaseTag",
      "sourceCommit",
      "archiveSha256",
      "runId",
    ]);
    for (const parameter of Object.values(document.parameters) as {
      interpolationType: string;
      allowedPattern: string;
    }[]) {
      expect(parameter.interpolationType).toBe("ENV_VAR");
      expect(parameter.allowedPattern).toMatch(/^\^.*\$$/);
    }
    expect(document.mainSteps).toHaveLength(1);
    expect(document.mainSteps[0].inputs.timeoutSeconds).toBe("1200");
    expect(document.mainSteps[0].inputs.runCommand.at(-1)).toBe(
      'exec /usr/local/libexec/gwrk-deploy deploy --release-tag "$SSM_releaseTag" --source-commit "$SSM_sourceCommit" --archive-sha256 "$SSM_archiveSha256" --run-id "$SSM_runId"',
    );
    expect(JSON.stringify(document)).not.toContain("{{");
  });
});
