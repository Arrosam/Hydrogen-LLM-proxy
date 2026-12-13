import type { Catalog } from "../catalog/catalog";
import type { ServiceFactory } from "../execution/serviceFactory";
import type { UpstreamClient } from "../core/upstream/client";
import type { ServiceRepo } from "../persistence/serviceRepo";
import type { TokenRepo } from "../persistence/tokenRepo";
import type { RequestLogger } from "../observability/requestLogger";
import type { UsageMeter } from "../observability/usageMeter";
import type { ActiveRequestRegistry } from "../observability/activeRequests";
import type { ReplayKeyring } from "../security/replayKeys";
import type { ReplayEnvelope } from "../core/envelope/restore";

/** Replay key material and the envelope bound to it (ARCH §3, §6). */
export interface ProxyReplay { keyring: ReplayKeyring; envelope: ReplayEnvelope }

/** Everything the client-facing proxy needs, injected by the composition root. */
export interface ProxyDeps {
  logMaxChars?: () => number;
  /** Shared restore admission barrier; release only after upstream/job work ends. */
  requestGate?: { acquire(): () => void };
  /** Stable server-held master/session secret used only for signed video capabilities. */
  videoSigningKey?: string;
  /** Absent = no restore and no sealing (no private bytes on public output). */
  replay?: ProxyReplay;
  services: ServiceRepo;
  factory: ServiceFactory;
  tokens: TokenRepo;
  catalog: Catalog;
  transport: UpstreamClient;
  logger: RequestLogger;
  usage: UsageMeter;
  activeRequests: ActiveRequestRegistry;
  /** Silence allowed on a streaming request before the SSE response is
   * committed and keep-alive pings start. Default 2500ms. */
  streamCommitGraceMs?: number;
  /** Interval between keep-alive pings once committed. Default 10000ms. */
  streamPingIntervalMs?: number;
  /** Silence allowed on a NON-streaming request before 200 is committed and
   * whitespace heartbeats flow into the JSON body (defeats intermediary idle
   * timeouts, e.g. Cloudflare's ~100s 524). 0 disables. Default 30000ms. */
  jsonCommitGraceMs?: number;
}