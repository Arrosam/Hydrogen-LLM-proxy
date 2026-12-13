import { eq } from "drizzle-orm";
import type { DB } from "../db";
import { providers, type Provider } from "../db/schema";
import { asMillis } from "../util/time";
import { decryptProviderKey, encryptProviderKey } from "../security/providerKeys";
import type { ProviderEndpointConfig, UpstreamProvider } from "../core/upstream/endpoints";
import type { AnthropicVersion } from "../core/format/anthropicVersion";
import type { ProviderType } from "../core/format/family";
import type { EgressProxy } from "../core/upstream/egress/types";
import type { ReplayPolicy } from "../core/context/policy";
import { ReplayKeyring } from "../security/replayKeys";

export interface ProviderInput extends ProviderEndpointConfig {
  name: string;
  /** Plaintext API key. undefined = leave unchanged (update); null/"" = clear. */
  apiKey?: string | null;
  extraHeaders?: Record<string, string> | null;
  /** Hard cap on output tokens the provider accepts (thinking budgets fit under it). */
  maxOutputTokens?: number | null;
  /** Additional wire-format endpoints (same key/headers, different family+URL). */
  altEndpoints?: ProviderEndpointConfig[] | null;
  /** Egress proxy to route this provider's traffic through. null = direct. */
  proxyId?: number | null;
  /** Stored partial replay policy (ARCH §4.4). null = defaults. */
  replayPolicy?: Partial<ReplayPolicy> | null;
  enabled?: boolean;
}

/** Provider shape safe to return over the API (no secret material). */
export interface PublicProvider {
  id: number;
  name: string;
  type: ProviderType;
  baseUrl: string;
  anthropicVersion: AnthropicVersion | null;
  hasKey: boolean;
  extraHeaders: Record<string, string> | null;
  maxOutputTokens: number | null;
  altEndpoints: ProviderEndpointConfig[] | null;
  proxyId: number | null;
  /** The stored partial policy exactly as saved; null = defaults (ARCH §4.4). */
  replayPolicy: Partial<ReplayPolicy> | null;
  enabled: boolean;
  createdAt: number;
}

/** Provider persistence + key (de)cryption. The master key is injected. */
export class ProviderRepo {
  /** Derives the opaque producer key (ARCH §3) from the same master key that
   * encrypts provider credentials; never serialized. */
  private readonly keyring: ReplayKeyring;

  constructor(
    private readonly db: DB,
    private readonly masterKey: Buffer,
    /** Resolves a provider's egress proxy. Omitted = every provider is direct. */
    private readonly proxies?: { forProvider(id: number | null | undefined): EgressProxy | null },
  ) {
    this.keyring = new ReplayKeyring(masterKey);
  }

  list(): Provider[] {
    return this.db.select().from(providers).all();
  }

  get(id: number): Provider | undefined {
    return this.db.select().from(providers).where(eq(providers.id, id)).get();
  }

  getByName(name: string): Provider | undefined {
    return this.db.select().from(providers).where(eq(providers.name, name)).get();
  }

  create(input: ProviderInput): Provider {
    const keyCols =
      input.apiKey && input.apiKey.length > 0
        ? encryptProviderKey(input.apiKey, this.masterKey)
        : { keyCiphertext: null, keyIv: null, keyTag: null };
    return this.db
      .insert(providers)
      .values({
        name: input.name,
        type: input.type,
        baseUrl: input.baseUrl,
        anthropicVersion: input.anthropicVersion ?? null,
        ...keyCols,
        extraHeaders: input.extraHeaders ?? null,
        maxOutputTokens: input.maxOutputTokens ?? null,
        altEndpoints: input.altEndpoints ?? null,
        proxyId: input.proxyId ?? null,
        replayPolicy: input.replayPolicy ?? null,
        enabled: input.enabled ?? true,
      })
      .returning()
      .get();
  }

  update(id: number, input: Partial<ProviderInput>): Provider | undefined {
    const patch: Record<string, unknown> = {};
    if (input.name !== undefined) patch.name = input.name;
    if (input.type !== undefined) patch.type = input.type;
    if (input.baseUrl !== undefined) patch.baseUrl = input.baseUrl;
    if (input.anthropicVersion !== undefined) patch.anthropicVersion = input.anthropicVersion;
    if (input.extraHeaders !== undefined) patch.extraHeaders = input.extraHeaders;
    if (input.maxOutputTokens !== undefined) patch.maxOutputTokens = input.maxOutputTokens;
    if (input.altEndpoints !== undefined) patch.altEndpoints = input.altEndpoints;
    if (input.proxyId !== undefined) patch.proxyId = input.proxyId;
    if (input.replayPolicy !== undefined) patch.replayPolicy = input.replayPolicy;
    if (input.enabled !== undefined) patch.enabled = input.enabled;
    if (input.apiKey !== undefined) {
      if (input.apiKey === null || input.apiKey === "") {
        Object.assign(patch, { keyCiphertext: null, keyIv: null, keyTag: null });
      } else {
        Object.assign(patch, encryptProviderKey(input.apiKey, this.masterKey));
      }
    }
    if (Object.keys(patch).length === 0) return this.get(id);
    return this.db.update(providers).set(patch).where(eq(providers.id, id)).returning().get();
  }

  delete(id: number): void {
    this.db.delete(providers).where(eq(providers.id, id)).run();
  }

  toPublic(p: Provider, includeHeaders = false): PublicProvider {
    return {
      id: p.id,
      name: p.name,
      type: p.type,
      baseUrl: p.baseUrl,
      anthropicVersion: p.anthropicVersion ?? null,
      hasKey: Boolean(p.keyCiphertext),
      extraHeaders: includeHeaders ? p.extraHeaders ?? null : null,
      maxOutputTokens: p.maxOutputTokens ?? null,
      altEndpoints: p.altEndpoints ?? null,
      proxyId: p.proxyId ?? null,
      replayPolicy: p.replayPolicy ?? null,
      enabled: p.enabled,
      createdAt: asMillis(p.createdAt),
    };
  }

  /** Opaque producer key of one endpoint of a provider row (ARCH §3): same row
   * and base URL give the same key; another base URL or master key does not. */
  producerKey(providerId: number, baseUrl: string): string {
    return this.keyring.producerKey(providerId, baseUrl);
  }

  /**
   * Materialize a provider row (decrypted key) for making upstream calls.
   *
   * This is the single place a stored provider becomes network configuration,
   * so it is also where its egress proxy is attached. `proxies` is optional:
   * without it every provider materializes exactly as it did before proxies
   * existed, which is what keeps the ~10 hand-built ProviderRepo instances in
   * the test suite compiling and behaving unchanged.
   */
  toUpstream(p: Provider): UpstreamProvider {
    return {
      type: p.type,
      baseUrl: p.baseUrl,
      anthropicVersion: p.anthropicVersion ?? null,
      apiKey: decryptProviderKey(p, this.masterKey),
      extraHeaders: p.extraHeaders ?? null,
      proxy: this.proxies?.forProvider(p.proxyId) ?? null,
    };
  }
}
