/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { execFileSync } from "node:child_process";
import * as crypto from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, join, resolve } from "node:path";
import type { Writable } from "node:stream";
import type Database from "better-sqlite3";
import fastify, { type FastifyRequest } from "fastify";
import { QuotaProber } from "../adapters/agents/quota-prober.js";
import { loadRegistry } from "../adapters/agents/registry-loader.js";
import {
  exitCli,
  logCliOutput,
  warnCli,
} from "../adapters/cli/output-scope.js";
import { gwrkRuntimeDir, usesHostedRuntime } from "../adapters/config/paths.js";
import { createGitVcsAdapter } from "../adapters/git/index.js";
import {
  localRepositoryGitEnv,
  repositoryGitEnv,
} from "../adapters/git/process-env.js";
import { createGitHubHarvestAdapter } from "../adapters/github/index.js";
import { createHarvestExecutionAdapter } from "../adapters/harvest/index.js";
import { createSlackNotificationAdapter } from "../adapters/notifications/index.js";
import {
  acquireEffectsLock,
  acquireInstanceLock,
  acquireLedgerLock,
  acquireSharedLedgerLock,
} from "../adapters/server/instance-lock.js";
import {
  createSqliteOperationsStoreAdapter,
  createSqliteProjectRegistryAdapter,
} from "../adapters/sqlite/index.js";
import {
  type OutboxDeliveryService,
  createOutboxDeliveryService,
} from "../application/delivery/outbox.js";
import {
  type DurableHarvestService,
  createDurableHarvestService,
} from "../application/harvest/index.js";
import {
  type ProjectRoutingService,
  createProjectRoutingService,
} from "../application/project-routing/index.js";
import {
  closeDb,
  getDbPath,
  openDatabase,
  verifyMigrationInventory,
} from "../db/index.js";
import {
  DEFAULT_HOSTED_SECURITY_POLICY,
  classifyHostedRoute,
} from "../domain/auth-policy.js";
import { PENDING_LEDGER_RESTORE } from "../domain/ledger-backup.js";
import type { AllowedRunnerKind } from "../domain/project-registry.js";
import { isPrivateRunnerBind } from "../domain/release-packaging.js";
import type { NotificationPort } from "../ports/notification-port.js";
import type {
  ClockPort,
  GitHubHarvestPort,
  HarvestExecutionPort,
  OperationsStorePort,
  WorkerExecutionPort,
} from "../ports/operations-port.js";
import type { RateAdmissionPort } from "../ports/rate-admission-port.js";
import type { InstanceLockHandle } from "../ports/release-ops-port.js";
import type { ProjectRegistryPort } from "../ports/store-port.js";
import type { VcsPort } from "../ports/vcs-port.js";
import type { AgentBackendId, GwrkConfig } from "../utils/config.js";
import { CommandError } from "../utils/signal.js";
import { registerHostedAuthBounds } from "./auth-bounds.js";
import {
  type HostedAuthGuardOptions,
  registerHostedAuthGuard,
  resolveVerifiedPrincipal,
} from "./auth-guard.js";
import { createSanitizedLoggerOptions, sanitizeText } from "./auth-logging.js";
import { BackendSelector } from "./backend-selector.js";
import {
  DeployRuntime,
  RuntimeActivity,
  assertPrivateRuntimeDir,
  listenDeployControl,
  permitsStandby,
} from "./deploy-runtime.js";
import { type DispatchLedgerScope, DispatchQueue } from "./dispatch.js";
import { GitManager } from "./git-manager.js";
import { githubWebhookPlugin } from "./github.js";
import { HarvestWatcher } from "./harvest-watcher.js";
import { PlanHeartbeat } from "./heartbeat.js";
import { LifecycleMonitor } from "./lifecycle.js";
import { SystemMonitor } from "./monitor.js";
import { NetworkMonitor } from "./network.js";
import { removePid, writePid } from "./pid.js";
import { type AuthRoutesOptions, registerAuthRoutes } from "./routes/auth.js";
import { decisionsRoutes } from "./routes/decisions.js";
import { dispatchRoutes } from "./routes/dispatch.js";
import { healthRoutes } from "./routes/health.js";
import { notifyRoutes } from "./routes/notify.js";
import { planRoutes } from "./routes/plan.js";
import { projectsRoutes } from "./routes/projects.js";
import { runsRoutes } from "./routes/runs.js";
import { statusRoutes } from "./routes/status.js";
import { SandboxManager } from "./sandbox.js";
import { getSlackApp, startSlackApp, stopSlackApp } from "./slack.js";
import { startTelegramBot } from "./telegram.js";
import type { SandboxInfo } from "./types.js";

export { BackendSelector } from "./backend-selector.js";
export { QuotaProber } from "../adapters/agents/quota-prober.js";
export { loadRegistry } from "../adapters/agents/registry-loader.js";

let backendSelector: BackendSelector | undefined;
export function getBackendSelector(
  projectRoot: string = process.cwd(),
): BackendSelector {
  if (!backendSelector) {
    const registry = loadRegistry(projectRoot);
    const prober = new QuotaProber(projectRoot);
    backendSelector = new BackendSelector(registry, prober);
  }
  return backendSelector;
}

export interface ServerPidScope {
  writePid(pid: number): void;
  removePid(): void;
}

export interface HostedServerAuthOptions extends HostedAuthGuardOptions {
  readonly sessions?: AuthRoutesOptions["sessions"];
  readonly rateAdmission?: RateAdmissionPort;
}

export interface ServerStartOptions {
  handleSignals?: boolean;
  projectRoot?: string;
  pid?: ServerPidScope;
  ledger?: DispatchLedgerScope;
  sandbox?: SandboxManager;
  gitEnv?: (repoPath?: string) => NodeJS.ProcessEnv;
  registry?: ProjectRegistryPort;
  operationsStore?: OperationsStorePort;
  routingService?: ProjectRoutingService;
  vcs?: VcsPort;
  github?: GitHubHarvestPort;
  worker?: WorkerExecutionPort;
  harvestExecutor?: HarvestExecutionPort;
  outbox?: OutboxDeliveryService;
  harvestService?: DurableHarvestService;
  notifier?: NotificationPort;
  clock?: ClockPort;
  ownerId?: string;
  leaseDurationMs?: number;
  heartbeatIntervalMs?: number | null;
  maxCrashRecoveryAttempts?: number;
  autoResumeWebhook?: boolean;
  transport?: "trusted_local" | "hosted";
  localDefaultProjectId?: string;
  resolvePrincipal?: (request: FastifyRequest) =>
    | {
        principalType: "cli_token" | "google_sub";
        principalId: string;
      }
    | undefined;
  hostedAuth?: HostedServerAuthOptions;
  initHostedAuth?: (deps: {
    db: Database.Database;
    clock: ClockPort;
  }) => Promise<HostedServerAuthOptions | undefined>;
  runnerKind?: AllowedRunnerKind;
  useProjectRegistry?: boolean;
  loggerStream?: Writable;
  deployment?: { slot: "blue" | "green"; runtimeDir: string; port: number };
}

export function isLoopbackListenHost(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  return (
    normalized === "localhost" ||
    normalized === "127.0.0.1" ||
    normalized === "::1" ||
    normalized === "[::1]"
  );
}

export class ScopedSandboxManager extends SandboxManager {
  private readonly root: string;
  private readonly gitEnv: (repoPath?: string) => NodeJS.ProcessEnv;
  private readonly childManagers = new Map<string, ScopedSandboxManager>();
  private readonly workDirRoots = new Map<string, string>();

  constructor(
    root: string,
    private readonly scopedGitEnv?: (repoPath?: string) => NodeJS.ProcessEnv,
    private readonly registry?: ProjectRegistryPort,
  ) {
    const normalizedRoot = resolve(root);
    super(normalizedRoot);
    this.root = normalizedRoot;
    this.gitEnv =
      scopedGitEnv ??
      ((targetRoot?: string) => repositoryGitEnv(targetRoot ?? normalizedRoot));
  }

  protected override gitOptions() {
    return { env: this.gitEnv(this.root) };
  }

  private managerForRoot(targetRoot: string): ScopedSandboxManager {
    const normalized = resolve(targetRoot);
    if (normalized === this.root) return this;
    let manager = this.childManagers.get(normalized);
    if (!manager) {
      manager = new ScopedSandboxManager(normalized, this.scopedGitEnv);
      this.childManagers.set(normalized, manager);
    }
    return manager;
  }

  private knownRoots(): string[] {
    const roots = new Set<string>([this.root, ...this.childManagers.keys()]);
    if (this.registry) {
      for (const project of this.registry.listProjects()) {
        const checkoutRoot = project.mirrorPath ?? project.localRoot;
        if (checkoutRoot) {
          roots.add(resolve(checkoutRoot));
        }
      }
    }
    return Array.from(roots);
  }

  private resolveWorkDirRoot(workDir: string): string {
    const normalizedWorkDir = resolve(workDir);
    const tracked = this.workDirRoots.get(normalizedWorkDir);
    if (tracked) return tracked;
    const sandboxesDir = dirname(normalizedWorkDir);
    const runsDir = dirname(sandboxesDir);
    if (
      basename(sandboxesDir) === "sandboxes" &&
      basename(runsDir) === ".runs"
    ) {
      return dirname(runsDir);
    }
    return this.root;
  }

  private pruneOwnRoot(): void {
    const hasGitRepo =
      existsSync(join(this.root, ".git")) ||
      (existsSync(join(this.root, "HEAD")) &&
        existsSync(join(this.root, "objects")));
    if (!hasGitRepo) return;
    try {
      execFileSync("git", ["worktree", "prune"], {
        cwd: this.root,
        ...(this.scopedGitEnv
          ? this.gitOptions()
          : { env: localRepositoryGitEnv(this.root) }),
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 5_000,
      });
    } catch (err) {
      warnCli(
        `Failed to prune git worktrees in ${this.root}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private listOwnSandboxes(): SandboxInfo[] {
    return this.listRecords()
      .filter(({ orphaned }) => !orphaned)
      .map(
        ({ workDir, featureId, createdAt }) =>
          ({
            workDir,
            featureId,
            taskId: basename(workDir).split("-").at(-2) ?? "",
            status: "running",
            startedAt: createdAt,
          }) as SandboxInfo,
      );
  }

  override async createSandbox(
    opts: Parameters<SandboxManager["createSandbox"]>[0],
  ): Promise<string> {
    const targetRoot = resolve(opts.projectRoot || this.root);
    const manager = this.managerForRoot(targetRoot);
    const workDir =
      manager === this
        ? await super.createSandbox({ ...opts, projectRoot: targetRoot })
        : await manager.createSandbox({ ...opts, projectRoot: targetRoot });
    this.workDirRoots.set(resolve(workDir), targetRoot);
    return workDir;
  }

  override async destroySandbox(
    workDir: string,
    featureId: string,
    options?: Parameters<SandboxManager["destroySandbox"]>[2],
  ): Promise<void> {
    const normalizedWorkDir = resolve(workDir);
    const targetRoot = this.resolveWorkDirRoot(normalizedWorkDir);
    const manager = this.managerForRoot(targetRoot);
    try {
      if (manager === this) {
        await super.destroySandbox(workDir, featureId, options);
      } else {
        await manager.destroySandbox(workDir, featureId, options);
      }
    } finally {
      this.workDirRoots.delete(normalizedWorkDir);
    }
  }

  override async pruneSandboxes(): Promise<void> {
    for (const targetRoot of this.knownRoots()) {
      const manager = this.managerForRoot(targetRoot);
      if (manager === this) {
        this.pruneOwnRoot();
      } else {
        await manager.pruneSandboxes();
      }
    }
  }

  override async listSandboxes(): Promise<SandboxInfo[]> {
    const results: SandboxInfo[] = [];
    const seen = new Set<string>();
    for (const targetRoot of this.knownRoots()) {
      const manager = this.managerForRoot(targetRoot);
      const items =
        manager === this
          ? this.listOwnSandboxes()
          : await manager.listSandboxes();
      for (const item of items) {
        const key = resolve(item.workDir);
        if (seen.has(key)) continue;
        seen.add(key);
        results.push(item);
      }
    }
    return results;
  }
}

let slackInUse = false;

export function resolveDeploymentSlot(env: NodeJS.ProcessEnv = process.env) {
  if (!env.GWRK_DEPLOY_SLOT) return undefined;
  if (!["blue", "green"].includes(env.GWRK_DEPLOY_SLOT))
    throw new Error("Invalid deployment slot");
  const slot = env.GWRK_DEPLOY_SLOT as "blue" | "green";
  const runtimeDir = env.GWRK_RUNTIME_DIR;
  const port = Number(env.GWRK_LISTEN_PORT);
  if (
    !runtimeDir ||
    !runtimeDir.startsWith("/") ||
    basename(runtimeDir) !== slot ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535
  )
    throw new Error(
      "Slot requires its own runtime directory and explicit listen port",
    );
  return { slot, runtimeDir, port };
}

export async function startServer(
  inputConfig: GwrkConfig,
  options: ServerStartOptions = { handleSignals: true },
) {
  const slot = options.deployment ?? resolveDeploymentSlot();
  if (slot) assertPrivateRuntimeDir(slot.runtimeDir);
  const config = slot
    ? { ...inputConfig, server: { ...inputConfig.server, port: slot.port } }
    : inputConfig;
  const hosted = usesHostedRuntime();
  if (hosted && !isPrivateRunnerBind(config.server.host)) {
    throw new Error("The hosted runner requires a private listen address.");
  }
  const instanceLock =
    hosted || slot
      ? acquireInstanceLock(slot?.runtimeDir ?? gwrkRuntimeDir(), process.pid)
      : undefined;
  let ledgerLock: InstanceLockHandle | undefined;
  try {
    if (instanceLock) {
      const ledgerPath = options.ledger?.db.name ?? getDbPath();
      ledgerLock = slot
        ? acquireSharedLedgerLock(ledgerPath, process.pid)
        : acquireLedgerLock(ledgerPath, process.pid);
      if (slot && options.ledger) verifyMigrationInventory(options.ledger.db);
      if (existsSync(join(dirname(ledgerPath), PENDING_LEDGER_RESTORE))) {
        throw new Error(
          "An unfinished ledger restore blocks startup. Retry 'gwrk db restore' with the original backup.",
        );
      }
    }
    return await startLockedServer(
      config,
      options,
      instanceLock,
      ledgerLock,
      hosted,
      hosted ? process.env.GWRK_APPROVED_AGENT : undefined,
      slot,
    );
  } catch (error) {
    ledgerLock?.release();
    instanceLock?.release();
    throw error;
  }
}

async function startLockedServer(
  config: GwrkConfig,
  options: ServerStartOptions,
  instanceLock: InstanceLockHandle | undefined,
  ledgerLock: InstanceLockHandle | undefined,
  hosted: boolean,
  approvedBackend: AgentBackendId | undefined,
  slot?: { slot: "blue" | "green"; runtimeDir: string; port: number },
) {
  const projectRoot = resolve(options.projectRoot ?? process.cwd());
  const canonicalRoot = existsSync(projectRoot)
    ? realpathSync(projectRoot)
    : projectRoot;
  const gitEnv =
    options.gitEnv ??
    (options.projectRoot !== undefined || options.ledger
      ? (targetRoot?: string) => repositoryGitEnv(targetRoot ?? projectRoot)
      : undefined);
  const pid =
    options.pid ??
    (slot
      ? {
          writePid: (value: number) => writePid(value, slot.runtimeDir),
          removePid: () => removePid(slot.runtimeDir),
        }
      : { writePid, removePid });
  const server = fastify({
    logger: createSanitizedLoggerOptions({
      stream: options.loggerStream,
    }),
    bodyLimit: DEFAULT_HOSTED_SECURITY_POLICY.httpBodyMaxBytes,
    http: {
      maxHeaderSize: DEFAULT_HOSTED_SECURITY_POLICY.httpHeaderMaxBytes,
    },
  });

  let deployment: DeployRuntime | undefined;
  const releaseVersion = (
    createRequire(import.meta.url)("../../package.json") as { version: string }
  ).version;
  const activity = new RuntimeActivity();
  const admitted = new WeakMap<FastifyRequest, () => void>();
  if (slot) {
    server.addHook("onRequest", async (request, reply) => {
      reply
        .header("X-Gwrk-Deploy-Slot", slot.slot)
        .header("X-Gwrk-Release", releaseVersion);
      if (permitsStandby(request.method, request.url)) return;
      if (!deployment?.admitsEffects())
        return reply
          .header("Retry-After", "5")
          .code(503)
          .send({ ok: false, code: "SLOT_NOT_ACTIVE" });
      const pending = new Promise<void>((resolve) =>
        admitted.set(request, resolve),
      );
      activity.track(pending);
    });
    server.addHook("onRoute", (route) => {
      const handler = route.handler;
      route.handler = function (request, reply) {
        const work = Promise.resolve(handler.call(this, request, reply));
        if (!permitsStandby(request.method, request.url)) activity.track(work);
        return work;
      };
    });
    server.addHook("onResponse", async (request) => {
      admitted.get(request)?.();
      admitted.delete(request);
    });
    server.addHook("onRequestAbort", async (request) => {
      admitted.get(request)?.();
      admitted.delete(request);
    });
  }

  // Derive transport mode from hosted runtime or listener bind address unless explicitly overridden.
  const effectiveTransport: "trusted_local" | "hosted" =
    options.transport ??
    (hosted || !isLoopbackListenHost(config.server.host)
      ? "hosted"
      : "trusted_local");
  const runnerKind: AllowedRunnerKind =
    options.runnerKind ??
    (effectiveTransport === "hosted" ? "hosted" : "local");

  let ownedDb: Database.Database | undefined;
  const serverShutdown = new AbortController();
  try {
    let sharedDb: Database.Database | undefined = options.ledger?.db;
    let registry: ProjectRegistryPort | undefined = options.registry;
    if (!registry) {
      if (sharedDb) {
        registry = createSqliteProjectRegistryAdapter({ db: sharedDb });
      } else if (
        options.useProjectRegistry ||
        effectiveTransport === "hosted" ||
        Boolean(options.initHostedAuth)
      ) {
        ownedDb = openDatabase(slot ? { migrationMode: "verify-only" } : {});
        sharedDb = ownedDb;
        registry = createSqliteProjectRegistryAdapter({ db: ownedDb });
      }
    }

    const operationsStore: OperationsStorePort | undefined =
      options.operationsStore ??
      (sharedDb
        ? createSqliteOperationsStoreAdapter({ db: sharedDb })
        : undefined);

    const enrolledCount = registry ? registry.listProjects().length : 0;
    const enforceRegistryScope = Boolean(
      options.registry || effectiveTransport === "hosted" || enrolledCount > 0,
    );
    const activeRegistry = enforceRegistryScope ? registry : undefined;
    const durableRegistry =
      activeRegistry ?? (operationsStore ? registry : undefined);
    const localDefaultProjectId =
      options.localDefaultProjectId ??
      activeRegistry?.findByLocalRoot(canonicalRoot)?.projectId ??
      activeRegistry?.findByLocalRoot(projectRoot)?.projectId;

    const clock: ClockPort = options.clock ?? {
      nowIso: () => new Date().toISOString(),
      nowMs: () => Date.now(),
    };

    let hostedAuth = options.hostedAuth;
    if (!hostedAuth && options.initHostedAuth) {
      if (!sharedDb) {
        ownedDb = openDatabase(slot ? { migrationMode: "verify-only" } : {});
        sharedDb = ownedDb;
      }
      hostedAuth = await options.initHostedAuth({ db: sharedDb, clock });
    }
    const ownerId =
      options.ownerId ??
      `server:${process.pid}:${crypto.randomUUID().slice(0, 8)}`;

    const baseVcs = createGitVcsAdapter();
    const vcs: VcsPort = options.vcs ? { ...baseVcs, ...options.vcs } : baseVcs;
    const githubPort =
      options.github ??
      createGitHubHarvestAdapter({ signal: serverShutdown.signal });
    const notifier =
      options.notifier ??
      (durableRegistry
        ? createSlackNotificationAdapter({
            registry: durableRegistry,
            projectRoot,
            signal: serverShutdown.signal,
            transportTimeoutMs: 5_000,
          })
        : undefined);
    const routingService =
      options.routingService ??
      (activeRegistry
        ? createProjectRoutingService({
            registry: activeRegistry,
            notificationPort:
              notifier ??
              createSlackNotificationAdapter({
                registry: activeRegistry,
                projectRoot,
                signal: serverShutdown.signal,
                transportTimeoutMs: 5_000,
              }),
          })
        : undefined);
    const outbox: OutboxDeliveryService | undefined =
      options.outbox ??
      (operationsStore && durableRegistry && notifier
        ? createOutboxDeliveryService({
            store: operationsStore,
            registry: durableRegistry,
            notifier,
            clock,
            newId: () => crypto.randomUUID(),
          })
        : undefined);
    const harvestExecutor =
      options.harvestExecutor ??
      createHarvestExecutionAdapter({
        ...(sharedDb ? { db: sharedDb } : {}),
        ...(gitEnv ? { gitEnv } : {}),
      });
    const harvestService: DurableHarvestService | undefined =
      options.harvestService ??
      (operationsStore && durableRegistry && outbox
        ? createDurableHarvestService({
            store: operationsStore,
            registry: durableRegistry,
            vcs,
            github: githubPort,
            executor: harvestExecutor,
            outbox,
            clock,
            leaseDurationMs: options.leaseDurationMs,
            heartbeatIntervalMs: options.heartbeatIntervalMs,
          })
        : undefined);

    // GitHub webhook is optional — plugin handles the missing case gracefully
    if (!config.server.githubWebhookSecret) {
      warnCli(
        "GitHub webhook secret not configured. Webhook endpoint will be disabled. Set GITHUB_WEBHOOK_SECRET to enable.",
      );
    }

    const monitor = new SystemMonitor(config);
    const sandbox =
      options.sandbox ??
      (options.projectRoot !== undefined || activeRegistry !== undefined
        ? new ScopedSandboxManager(projectRoot, options.gitEnv, activeRegistry)
        : new SandboxManager(projectRoot));

    const sharedLedger: DispatchLedgerScope | undefined =
      options.ledger ??
      (sharedDb && localDefaultProjectId
        ? { db: sharedDb, projectId: localDefaultProjectId }
        : undefined);

    const git = new GitManager(projectRoot);
    const queue = new DispatchQueue(
      config,
      monitor,
      sandbox,
      projectRoot,
      sharedLedger,
      gitEnv,
      approvedBackend,
      activeRegistry,
      operationsStore || durableRegistry || options.worker
        ? {
            store: operationsStore,
            registry: durableRegistry,
            worker: options.worker,
            outbox,
            notifier,
            clock,
            github: githubPort,
            ownerId: `${ownerId}:dispatch`,
            leaseDurationMs: options.leaseDurationMs,
            heartbeatIntervalMs: options.heartbeatIntervalMs,
            maxCrashRecoveryAttempts: options.maxCrashRecoveryAttempts,
            onRecoveredMerge: harvestService
              ? async ({ project, operation, prNumber, mergeCommitSha }) => {
                  try {
                    await harvestService.runManualHarvest({
                      project,
                      featureId: operation.featureId,
                      phaseId: operation.phaseId,
                      prNumber,
                      commitSha: mergeCommitSha,
                      recipient: operation.recipient,
                      updateLocalTaskState: false,
                      ownerId: `${ownerId}:recovered-merge`,
                    });
                  } catch (err) {
                    server.log.warn(
                      `Recovered merge harvest failed for ${operation.operationId}: ${err instanceof Error ? err.message : String(err)}`,
                    );
                  }
                }
              : undefined,
          }
        : undefined,
    );
    // Hold new worker launches until startup recovery completes.
    if (slot || (operationsStore && durableRegistry)) {
      queue.pause();
    }

    const lifecycle = new LifecycleMonitor(config);
    const network = new NetworkMonitor(config);

    let closing = false;
    const reconnect = async () => {
      if (closing || (deployment && !deployment.admitsEffects())) return;
      server.log.info("Executing Graceful Reconnect Protocol...");
      lifecycle.setStatus("degraded");

      // 1. Re-sample system resources
      monitor.sample();

      // 2. Verify Git availability
      const gitOk = await sandbox.checkGit();

      if (closing || (deployment && !deployment.admitsEffects())) return;

      // 3. Verify network connectivity
      const networkOk = network.isOnline();

      if (gitOk && networkOk) {
        server.log.info("Reconnect successful. Resuming...");
        lifecycle.setStatus("ready");
        queue.resume();
      } else {
        server.log.warn(
          `Reconnect failed. Git: ${gitOk}, Network: ${networkOk}`,
        );
        lifecycle.setStatus("degraded");
      }
    };

    lifecycle.on("server:sleep", async () => {
      server.log.info("Sleep detected. Pausing...");
      queue.pause();
    });

    lifecycle.on("server:wake", async () => {
      server.log.info("Wake detected. Waiting for health checks...");
      await reconnect();
    });

    network.on("network:down", () => {
      server.log.warn("Network down. Pausing dispatch queue.");
      queue.pause();
    });

    network.on("network:up", async () => {
      server.log.info("Network up. Verifying health...");
      await reconnect();
    });

    let ownsPidRecord = false;
    const stopPollers: Array<() => void | Promise<void>> = [];
    const cleanup: Array<() => void | Promise<void>> = [];
    if (ownedDb) {
      const dbToClose = ownedDb;
      cleanup.push(() => {
        if (dbToClose.open) dbToClose.close();
      });
    }

    const shutdown = async () => {
      server.log.info("Shutting down server...");
      try {
        if (deployment) {
          const drained = await deployment.command({
            action: "drain",
            deadlineMs: 600000,
          });
          if (!drained.ok) {
            server.log.warn(
              "Slot still owns work. Shutdown refused until drain succeeds.",
            );
            return;
          }
        }
        await server.close();
        server.log.info("Server shut down.");
        if (options.handleSignals) process.exit(0);
      } catch (err) {
        server.log.error(err);
        if (options.handleSignals) exitCli(1);
      }
    };

    server.addHook("onClose", async () => {
      closing = true;
      serverShutdown.abort();
      process.off("SIGTERM", shutdown);
      process.off("SIGINT", shutdown);
      const errors: unknown[] = [];
      const releases = cleanup.splice(0);
      if (ownsPidRecord) {
        ownsPidRecord = false;
        releases.push(() => pid.removePid());
      }
      const releaseSafely = async (release: () => void | Promise<void>) => {
        try {
          await release();
        } catch (err) {
          errors.push(err);
        }
      };
      const drains = stopPollers.splice(0).map(releaseSafely);
      drains.push(releaseSafely(() => queue.close()));
      await Promise.all(drains);
      for (const release of releases) {
        await releaseSafely(release);
      }
      await releaseSafely(() => {
        try {
          if (ledgerLock && !options.ledger) closeDb();
        } finally {
          ledgerLock?.release();
          instanceLock?.release();
        }
      });
      if (errors.length === 1) throw errors[0];
      if (errors.length > 1)
        throw new AggregateError(errors, "Server cleanup failed");
    });

    if (slot)
      server.addHook("preClose", async () => {
        const result = await deployment?.command({
          action: "drain",
          deadlineMs: 600000,
        });
        if (result && !result.ok)
          throw new Error("Cannot close active slot before drain completes");
      });
    const useHostedAuthGuard = effectiveTransport === "hosted";

    if (useHostedAuthGuard) {
      registerHostedAuthGuard(server, {
        authenticate: hostedAuth?.authenticate,
        csrf: hostedAuth?.csrf,
        expectedOrigin: hostedAuth?.expectedOrigin,
      });
      registerHostedAuthBounds(server, {
        rateAdmission: hostedAuth?.rateAdmission,
        clock: options.clock,
      });
      server.setErrorHandler((error, request, reply) => {
        request.log.error({ err: error }, "request error");
        const err = error as { statusCode?: unknown; code?: unknown };
        const rawStatus =
          typeof err?.statusCode === "number" &&
          Number.isInteger(err.statusCode)
            ? err.statusCode
            : 500;
        if (err?.code === "FST_ERR_CTP_BODY_TOO_LARGE" || rawStatus === 413) {
          return reply.code(413).send({
            ok: false,
            code: "PAYLOAD_TOO_LARGE",
            error: "Payload too large",
            requestId: request.id,
          });
        }
        if (rawStatus === 415) {
          return reply.code(415).send({
            ok: false,
            code: "UNSUPPORTED_MEDIA_TYPE",
            error: "Unsupported media type",
            requestId: request.id,
          });
        }
        if (rawStatus >= 400 && rawStatus < 500) {
          const code =
            rawStatus === 400
              ? "INVALID_REQUEST"
              : rawStatus === 401
                ? "AUTH_REQUIRED"
                : rawStatus === 403
                  ? "REQUEST_DENIED"
                  : rawStatus === 404
                    ? "ROUTE_NOT_FOUND"
                    : rawStatus === 405
                      ? "METHOD_NOT_ALLOWED"
                      : rawStatus === 408
                        ? "REQUEST_ABORTED"
                        : rawStatus === 429
                          ? "RATE_LIMIT_EXCEEDED"
                          : "INVALID_REQUEST";
          return reply.code(rawStatus).send({
            ok: false,
            code,
            error: rawStatus === 400 ? "Invalid request" : "Request denied",
            requestId: request.id,
          });
        }
        const status = rawStatus === 503 ? 503 : 500;
        return reply.code(status).send({
          ok: false,
          code: status === 503 ? "SERVICE_UNAVAILABLE" : "INTERNAL_ERROR",
          error:
            status === 503 ? "Service unavailable" : "Internal server error",
          requestId: request.id,
        });
      });
      server.addHook("onSend", async (request, reply, payload) => {
        if (
          reply.statusCode >= 400 &&
          typeof payload === "string" &&
          payload.startsWith("{")
        ) {
          try {
            const parsed = JSON.parse(payload) as Record<string, unknown>;
            if (
              parsed &&
              typeof parsed === "object" &&
              !Array.isArray(parsed)
            ) {
              if (parsed.ok === true) {
                return payload;
              }
              parsed.ok = false;
              parsed.requestId = request.id;
              parsed.candidateSlugs = undefined;
              if (reply.statusCode >= 500) {
                const isUnavailable = reply.statusCode === 503;
                if (
                  typeof parsed.code !== "string" ||
                  parsed.code.length === 0
                ) {
                  parsed.code = isUnavailable
                    ? "SERVICE_UNAVAILABLE"
                    : "INTERNAL_ERROR";
                }
                parsed.error = isUnavailable
                  ? "Service unavailable"
                  : "Internal server error";
                parsed.message = undefined;
              } else {
                if (typeof parsed.error === "string") {
                  parsed.error = sanitizeText(parsed.error);
                }
                if (typeof parsed.message === "string") {
                  parsed.message = sanitizeText(parsed.message);
                }
              }
              return JSON.stringify(parsed);
            }
          } catch {
            // ignore JSON parse errors
          }
        }
        return payload;
      });
      server.setNotFoundHandler((request, reply) => {
        const route = classifyHostedRoute({
          method: request.method,
          path: request.raw.url ?? request.url,
        });
        if (!route.allowed) {
          return reply.code(route.statusCode).send({
            ok: false,
            code: route.code,
            error: "Request denied",
            requestId: request.id,
          });
        }
        return reply.code(404).send({
          ok: false,
          code: "ROUTE_NOT_FOUND",
          error: "Request denied",
          requestId: request.id,
        });
      });
      if (hostedAuth?.sessions && hostedAuth?.csrf) {
        registerAuthRoutes(server, {
          sessions: hostedAuth.sessions,
          csrf: hostedAuth.csrf,
        });
      }
    }

    const effectiveResolvePrincipal = useHostedAuthGuard
      ? resolveVerifiedPrincipal
      : options.resolvePrincipal;

    const routeAuthOptions = enforceRegistryScope
      ? {
          registry: activeRegistry,
          transport: effectiveTransport,
          localDefaultProjectId,
          resolvePrincipal: effectiveResolvePrincipal,
        }
      : undefined;

    const statusRouteOptions =
      routeAuthOptions || operationsStore || sharedDb
        ? {
            ...routeAuthOptions,
            ...(operationsStore ? { operationsStore, clock } : {}),
            ...(sharedDb ? { db: sharedDb } : {}),
            ...(!routeAuthOptions && localDefaultProjectId
              ? { localDefaultProjectId }
              : {}),
          }
        : undefined;

    await healthRoutes(server, lifecycle, network, sandbox, {
      registry,
      operationsStore,
      notifier,
      runnerKind,
      ...(useHostedAuthGuard
        ? {
            transport: "hosted" as const,
            localDefaultProjectId,
            resolvePrincipal: resolveVerifiedPrincipal,
          }
        : {}),
    });
    await statusRoutes(
      server,
      monitor,
      queue,
      sandbox,
      lifecycle,
      network,
      statusRouteOptions,
    );
    await dispatchRoutes(server, queue, routeAuthOptions);
    await githubWebhookPlugin(server, {
      config,
      projectRoot,
      registry: activeRegistry,
      vcs,
      ledger: sharedLedger,
      gitEnv,
      ...(harvestService ? { harvestService } : {}),
      ...(operationsStore ? { store: operationsStore } : {}),
      github: githubPort,
      executor: harvestExecutor,
      ...(outbox ? { outbox } : {}),
      clock,
      ownerId: `${ownerId}:webhook`,
      trackWork: slot ? (work) => activity.track(work) : undefined,
      ...(options.autoResumeWebhook !== undefined
        ? { autoResume: options.autoResumeWebhook }
        : {}),
    });
    const trackSlotWork = slot
      ? (work: Promise<unknown>) => activity.track(work)
      : undefined;

    await notifyRoutes(
      server,
      projectRoot,
      trackSlotWork
        ? {
            ...routeAuthOptions,
            trackWork: trackSlotWork,
          }
        : routeAuthOptions,
    );
    await projectsRoutes(server, {
      ...routeAuthOptions,
      ...(sharedDb ? { db: sharedDb } : {}),
      queue,
      ...(!routeAuthOptions && localDefaultProjectId
        ? { localDefaultProjectId }
        : {}),
    });
    await planRoutes(server, {
      ...routeAuthOptions,
      ...(sharedDb ? { db: sharedDb } : {}),
      verifiedCheckoutRoot: projectRoot,
      ...(!routeAuthOptions && localDefaultProjectId
        ? { localDefaultProjectId }
        : {}),
      ...(trackSlotWork ? { trackWork: trackSlotWork } : {}),
    });
    await decisionsRoutes(server, {
      ...routeAuthOptions,
      verifiedCheckoutRoot: projectRoot,
      ...(!routeAuthOptions && localDefaultProjectId
        ? { localDefaultProjectId }
        : {}),
    });
    await runsRoutes(server, {
      ...routeAuthOptions,
      ...(sharedDb ? { db: sharedDb } : {}),
      verifiedCheckoutRoot: projectRoot,
      ...(!routeAuthOptions && localDefaultProjectId
        ? { localDefaultProjectId }
        : {}),
      ...(trackSlotWork ? { trackWork: trackSlotWork } : {}),
    });

    const address = await server.listen({
      port: config.server.port,
      host: config.server.host,
    });
    logCliOutput(`gwrk server listening on ${address}`);

    // Register cleanup before any service can start.
    const stopPolling = () => monitor.stopPolling();
    const stopLifecycle = () => lifecycle.stop();
    const stopNetwork = () => network.stop();
    stopPollers.push(stopPolling, stopLifecycle, stopNetwork);

    pid.writePid(process.pid);
    ownsPidRecord = true;

    let intakeStopping: Promise<void> = Promise.resolve();
    let effectsStarted = false;
    let planHeartbeat: PlanHeartbeat | undefined;
    let harvestWatcher: HarvestWatcher | undefined;
    let stopTelegram: Awaited<ReturnType<typeof startTelegramBot>>;
    const startEffects = async (recover: boolean) => {
      await intakeStopping;
      if (effectsStarted) return;
      // FR-002: Prune worktrees on startup
      if (recover) await sandbox.pruneSandboxes();

      // T035: Run startup recovery before draining dispatches or starting pollers.
      if (recover && operationsStore && durableRegistry) {
        await queue.recoverOnStartup();
        if (harvestService) {
          try {
            await harvestService.resumeIncomplete(`${ownerId}:startup`);
          } catch (err) {
            server.log.warn(
              `Startup harvest resume failed: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }
        if (outbox) {
          for (const project of durableRegistry.listProjects()) {
            if (closing) break;
            try {
              await outbox.flushPendingForProject(project.projectId);
            } catch (err) {
              server.log.warn(
                `Startup outbox flush failed for ${project.slug}: ${err instanceof Error ? err.message : String(err)}`,
              );
            }
          }
        }
        queue.resume();
      }

      monitor.startPolling();
      lifecycle.start();
      network.start();

      const slackApp = slackInUse ? null : getSlackApp();
      planHeartbeat ??= new PlanHeartbeat(
        config,
        slackApp,
        projectRoot,
        sharedLedger,
        activeRegistry || options.notifier
          ? { registry: activeRegistry, notifier: options.notifier }
          : undefined,
      );

      planHeartbeat.start();

      harvestWatcher ??= new HarvestWatcher(
        config,
        slackApp,
        projectRoot,
        sharedLedger,
        gitEnv,
        durableRegistry || harvestService || operationsStore
          ? {
              registry: durableRegistry,
              ...(harvestService ? { harvestService } : {}),
              ...(operationsStore ? { store: operationsStore } : {}),
              github: githubPort,
              vcs,
              executor: harvestExecutor,
              ...(outbox ? { outbox } : {}),
              ...(notifier ? { notifier } : {}),
              clock,
              ownerId: `${ownerId}:watcher`,
            }
          : undefined,
      );

      harvestWatcher.start();

      if (!slackInUse) {
        if (slackApp) {
          slackInUse = true;
          cleanup.push(async () => {
            try {
              await stopSlackApp();
            } finally {
              slackInUse = false;
            }
          });
        }
        const slackDeps = {
          queue,
          monitor,
          sandbox,
          lifecycle,
          network,
          git,
          projectRoot,
          config,
          ...(registry ? { registry } : {}),
          ...(routingService ? { routingService } : {}),
          ...(options.vcs || activeRegistry ? { vcs } : {}),
          ...(sharedDb ? { db: sharedDb } : {}),
          ...(operationsStore ? { operationsStore } : {}),
        };
        await startSlackApp(slackDeps);
      }

      stopTelegram = await startTelegramBot({
        queue,
        monitor,
        git,
        projectRoot,
        config,
      });
      queue.resume();
      effectsStarted = true;
    };
    const pauseEffects = async () => {
      effectsStarted = false;
      queue.pause();
      monitor.stopPolling();
      lifecycle.stop();
      network.stop();
      const pollers = [
        Promise.resolve(planHeartbeat?.pause()),
        Promise.resolve(harvestWatcher?.pause()),
      ];
      const intake: Promise<unknown>[] = [];
      if (slackInUse)
        intake.push(
          stopSlackApp().then(() => {
            slackInUse = false;
          }),
        );
      if (typeof stopTelegram === "function")
        intake.push(Promise.resolve(stopTelegram()));
      intakeStopping = Promise.all(intake).then(() => undefined);
      await intakeStopping;
      await Promise.all(pollers);
      await queue.waitForIdle();
      await activity.idle();
    };
    stopPollers.push(
      () => planHeartbeat?.stop(),
      () => harvestWatcher?.stop(),
      () => (typeof stopTelegram === "function" ? stopTelegram() : undefined),
    );
    if (slot) {
      const version = releaseVersion;
      deployment = new DeployRuntime({
        acquire: () =>
          acquireEffectsLock(dirname(slot.runtimeDir), process.pid),
        start: startEffects,
        pause: pauseEffects,
        version,
        slot: slot.slot,
      });
      const stopControl = await listenDeployControl(
        slot.runtimeDir,
        deployment,
        Boolean(instanceLock),
      );
      cleanup.push(stopControl);
    } else await startEffects(true);

    if (options.handleSignals) {
      process.on("SIGTERM", shutdown);
      process.on("SIGINT", shutdown);
    }

    return server;
  } catch (err) {
    serverShutdown.abort();
    try {
      await server.close();
    } catch (cleanupError) {
      server.log.error(cleanupError);
    }
    if (ownedDb?.open) {
      try {
        ownedDb.close();
      } catch (dbErr) {
        server.log.error(dbErr);
      }
    }
    server.log.error(err);
    if (options.handleSignals && !(err instanceof CommandError)) exitCli(1);
    throw err;
  }
}
