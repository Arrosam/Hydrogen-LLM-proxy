import { RequestGate } from "../util/requestGate";
import type Database from "better-sqlite3";
import { loadConfig, type AppConfig } from "../config";
import { setConfig } from "../context";
import { openDatabase, type DB } from "../db";
import { seedAdminIfEmpty, type SeedResult } from "../db/bootstrap";
import { verifyOrInitMasterKey } from "../security/masterKey";
// Side-effect import: registers all three wire formats with the format registry.
import "../core/format";
import { ProviderRepo } from "../persistence/providerRepo";
import { ProviderModelRepo } from "../persistence/providerModelRepo";
import { ModelRepo } from "../persistence/modelRepo";
import { MappingRepo } from "../persistence/mappingRepo";
import { ServiceRepo } from "../persistence/serviceRepo";
import { TokenRepo } from "../persistence/tokenRepo";
import { UserRepo } from "../persistence/userRepo";
import { RequestLogRepo } from "../persistence/requestLogRepo";
import { SettingsRepo } from "../persistence/settingsRepo";
import { StatsQueries } from "../persistence/statsQueries";
import { StatsCache } from "../persistence/statsCache";
import { LogPruner } from "../persistence/logPruner";
import { ImageCacheRepo } from "../persistence/imageCacheRepo";
import { ImageDescriptionCache } from "../execution/ocrCache";
import { Catalog } from "../catalog/catalog";
import { SsrfGuard } from "../core/upstream/ssrf";
import { UpstreamClient } from "../core/upstream/client";
import { ServiceValidator } from "../execution/serviceValidator";
import { ServiceFactory } from "../execution/serviceFactory";
import { HostedToolRepo } from "../persistence/hostedToolRepo";
import { ResponseRepo } from "../persistence/responseRepo";
import { RequestLogger } from "../observability/requestLogger";
import { UsageMeter } from "../observability/usageMeter";
import { ActiveRequestRegistry } from "../observability/activeRequests";
import { UpdateService } from "../update/updateService";
import { ProxyRepo } from "../persistence/proxyRepo";
import { EgressProxyPool } from "../core/upstream/egress/pool";
import { startupStage, startupStageAsync, type StartupReporter } from "../util/startup";
import { ResponsePruner } from "../persistence/responsePruner";
import { applyReplayPresets } from "../persistence/migrations/replayPresets";
import { consoleMigrationLog, migrateReplayV2, type MigrationLog } from "../persistence/migrations/replayV2";
import { proxyReplay } from "../transport/proxyController";
import type { ProxyReplay } from "../transport/deps";
import path from "node:path";

/**
 * The composition root: owns every long-lived instance and wires the dependency
 * graph. There is no global DB/singleton -- everything is constructed here and
 * injected. (The config singleton is the one exception, kept for the preserved
 * auth code that reads session settings synchronously.)
 */
export interface Container {
  config: AppConfig;
  sqlite: Database.Database;
  db: DB;
  providers: ProviderRepo;
  /** Egress proxy profiles; a provider may route its traffic through one. */
  proxies: ProxyRepo;
  /** Dispatchers for those proxies. Owned here so they are shut down once. */
  egressPool: EgressProxyPool;
  providerModels: ProviderModelRepo;
  models: ModelRepo;
  mappings: MappingRepo;
  services: ServiceRepo;
  hostedTools: HostedToolRepo;
  responses: ResponseRepo;
  responsePruner: ResponsePruner;
  tokens: TokenRepo;
  users: UserRepo;
  logs: RequestLogRepo;
  settings: SettingsRepo;
  stats: StatsQueries;
  statsCache: StatsCache;
  pruner: LogPruner;
  imageCache: ImageCacheRepo;
  catalog: Catalog;
  /** The one replay keyring of this process (ARCH §3, §6) and its envelope:
   * catalog producer keys, client restore and sealing all use it. */
  replay?: ProxyReplay;
  ssrf: SsrfGuard;
  transport: UpstreamClient;
  /** For URLs that arrive in a request rather than from an admin-saved row. */
  clientUrlTransport: UpstreamClient;
  validator: ServiceValidator;
  factory: ServiceFactory;
  requestLogger: RequestLogger;
  usageMeter: UsageMeter;
  activeRequests: ActiveRequestRegistry;
  updates: UpdateService;
  requestGate: RequestGate;
}

/** Load config, open + migrate the DB, verify the master key, seed the admin, wire everything. */
export async function boot(options: { deferredStats?: boolean; reportStartup?: StartupReporter; log?: MigrationLog } = {}): Promise<Container> {
  const report = options.reportStartup;
  const config = loadConfig();
  setConfig(config); // kept for auth/session (getConfig).

  const { db, sqlite } = openDatabase(config.dataDir, report);
  startupStage(report, "db.master_key", () => verifyOrInitMasterKey(db, config.masterKey));
  // One-time data migrations (ARCH §9.1, §9.2): after the drizzle migrations,
  // before anything is served. Each is guarded by its own settings marker.
  const log = options.log ?? consoleMigrationLog;
  startupStage(report, "db.replay_v2", () => migrateReplayV2(sqlite, config.dataDir, log));
  startupStage(report, "db.replay_presets", () => applyReplayPresets(db, log));

  const seed = await startupStageAsync(report, "db.admin", () => seedAdminIfEmpty(db, config.admin));
  if (seed.created) printInitialAdmin(seed);

  // The proxy repo is built before the provider repo because a materialized
  // provider carries its egress proxy: toUpstream() asks this for it.
  const proxies = new ProxyRepo(db, config.masterKey);
  const providers = new ProviderRepo(db, config.masterKey, proxies);
  const providerModels = new ProviderModelRepo(db);
  const models = new ModelRepo(db);
  const mappings = new MappingRepo(db);
  const services = new ServiceRepo(db);
  const tokens = new TokenRepo(db, config.masterKey);
  const users = new UserRepo(db);
  const logs = new RequestLogRepo(db);
  const settings = new SettingsRepo(db, {
    allowPrivate: config.allowPrivateUpstreams,
    logPayloadMaxChars: config.logPayloadMaxChars,
    simulatedStreamingTokenRate: config.simulatedStreamingTokenRate,
    sessionTtlMs: config.sessionTtlMs,
    imageCacheMaxBytes: config.imageCacheMaxBytes,
    promptCacheTtlMinutes: 30,
  });
  const stats = new StatsQueries(db);
  const hostedTools = new HostedToolRepo(db, config.masterKey);
  const responses = new ResponseRepo(db, () => settings.responseRetentionDays() * 86_400_000, Date.now, config.masterKey);
  startupStage(report, "responses.recover", () => responses.failInterrupted());
  // Expiry starts only after listen, on its own bounded worker connection.
  const responsePruner = new ResponsePruner(path.resolve(config.dataDir, "hydrogen.db"));
  // Production captures a fixed boundary only. The readonly seed worker starts
  // after listen; completed requests above the boundary are folded live.
  const statsCache = new StatsCache(stats, settings);
  startupStage(report, options.deferredStats ? "stats.prepare" : "stats.sync", () => {
    if (options.deferredStats) statsCache.prepareDeferred();
    else statsCache.init();
  });
  const pruner = new LogPruner(db);
  const imageCache = new ImageCacheRepo(db);

  const replay = proxyReplay(config.masterKey);
  const catalog = new Catalog(models, providers, mappings, replay?.keyring);
  const ssrf = new SsrfGuard({ allowPrivate: () => settings.allowPrivate(), allowlist: () => settings.allowlist() });
  const egressPool = new EgressProxyPool();
  const transport = new UpstreamClient(ssrf, egressPool);
  // The operator's relaxations (ALLOW_PRIVATE_UPSTREAMS, the allowlist) describe
  // where THEIR providers live. A URL a caller supplies must not inherit them, or
  // "allow my local Ollama" would also mean "let any key holder fetch my LAN".
  // A separate client, not a flag on the shared one: its DNS pins and sockets
  // can then never be answered from an address the relaxed guard approved.
  const clientUrlTransport = new UpstreamClient(new SsrfGuard({ allowPrivate: false, allowlist: () => [] }));
  const validator = new ServiceValidator(catalog, services);
  const activeRequests = new ActiveRequestRegistry();
  const factory = new ServiceFactory(
    services,
    { catalog, transport, clientUrlTransport, progress: activeRequests, simulatedStreamingTokenRate: () => settings.simulatedStreamingTokenRate(), promptCacheTtlMinutes: () => settings.promptCacheTtlMinutes(), serverToolNamePrefix: () => settings.serverToolNamePrefix() },
    () => settings.logPayloadMaxChars(),
    new ImageDescriptionCache(imageCache, () => settings.imageCacheMaxBytes()),
    hostedTools,
  );
  const requestLogger = new RequestLogger(logs, () => settings.logPayloadMaxChars(), statsCache);
  const usageMeter = new UsageMeter(tokens);
  const requestGate = new RequestGate();
  const updates = new UpdateService({ repo: config.updateRepo, restartEnabled: config.updateRestartEnabled });

  return {
    config, sqlite, db,
    providers, proxies, egressPool, providerModels, models, mappings, services, hostedTools, responses, responsePruner, tokens, users, logs, settings, stats, statsCache, pruner, imageCache,
    catalog, replay, ssrf, transport, clientUrlTransport, validator, factory, requestLogger, usageMeter, activeRequests, updates, requestGate,
  };
}

/** Print the initial admin credentials prominently so the user can log in. */
function printInitialAdmin(seed: SeedResult): void {
  const line = "=".repeat(64);
  const rows = [
    "",
    line,
    "  Hydrogen - initial admin credentials provisioned",
    `  URL:      http://localhost:<PORT>`,
    `  username: ${seed.username}`,
  ];
  if (seed.generated) {
    rows.push(`  password: ${seed.password}`);
    rows.push("  NOTE: this is a temporary password - you will be asked to");
    rows.push("        create a new one at first login.");
  } else {
    rows.push("  password: (the ADMIN_PASSWORD you set in the environment)");
  }
  rows.push(line, "");
  // eslint-disable-next-line no-console
  console.log(rows.join("\n"));
}
