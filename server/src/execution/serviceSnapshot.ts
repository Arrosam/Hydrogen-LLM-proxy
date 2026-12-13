import type { HttpTool } from "./toolHttp";

/** Feature configuration retained by one saved session. Credentials in tools
 * make this private metadata; ResponseRepo encrypts the complete snapshot. */
export interface SnapshotService {
  id: number;
  name: string;
  enabled: boolean;
  definition: unknown;
  tools: HttpTool[];
}

export interface ServiceSnapshot {
  version: 1;
  rootId: number;
  serverToolNamePrefix: string;
  /** Includes named stages and OCR/ASR services, recursively and without
   * consulting the live service graph when a session continues. */
  services: SnapshotService[];
}

/**
 * Apply tool revocation to a saved session. A snapshot keeps a tool only while
 * the operator still has it enabled and bound to the same service, and always
 * calls it at its current URL with its current headers -- so deleting,
 * disabling or unbinding a tool, or rotating its credential, takes effect on
 * the session's next turn. Names, schemas and policy stay frozen.
 */
export function withLiveTools(snapshot: ServiceSnapshot, live: { forService(serviceId: number): HttpTool[] }): ServiceSnapshot {
  return { ...snapshot, services: snapshot.services.map(service => {
    const bound = live.forService(service.id);
    return { ...service, tools: service.tools.flatMap(tool => {
      const current = bound.find(candidate => candidate.id === tool.id);
      return current ? [{ ...tool, url: current.url, headers: current.headers }] : [];
    }) };
  }) };
}
