import { historyItems, historyMessages, MAX_HISTORY_CONTEXT_BYTES, privateHistoryMessages, publicHistoryItem, withHistoryMessages } from "./conversationHistory";
import { isDeepStrictEqual } from "node:util";
import { and, asc, desc, eq, gt, inArray, lt, sql } from "drizzle-orm";
import type { DB } from "../db";
import { conversationItems, responseConversations, storedResponses, responseEvents } from "../db/schema";
import type { Message, ToolResultPart, ToolUsePart } from "../core/ir/content";
import { sameToolProvenance } from "../execution/serverTools";
import { genId } from "../util/ids";
import { decryptSecret, encryptSecret } from "../security/crypto";
import type { ServiceSnapshot } from "../execution/serviceSnapshot";

export type StoredResponse = typeof storedResponses.$inferSelect;
export type Conversation = typeof responseConversations.$inferSelect;
type ResponseInsert = typeof storedResponses.$inferInsert;
export type WireItem = Record<string, unknown>;
const RUNNING = ["queued", "in_progress"] as const;
/**
 * Conversations one API key may hold at a time. The state routes are exempt
 * from request quotas, so without a count ceiling a key could create rows
 * without end. Expired ones stop counting once retention removes them.
 */
export const MAX_CONVERSATIONS_PER_KEY = 1000;
const CONTEXT_LIMIT_MESSAGE = "Conversation exceeds the 25 MiB context limit";

export class ResponseStateError extends Error {
  constructor(message: string, readonly statusCode: number = 404) { super(message); }
}

/** Durable state owned by a single client API Key. All public operations take that owner. */
export class ResponseRepo {
  private maintenance = false;
  constructor(private readonly db: DB, private readonly retentionMs: () => number, private readonly now: () => number = Date.now,
    private readonly snapshotKey: Buffer | null = null) {}

  private encodeSnapshot(snapshot: ServiceSnapshot) {
    if (!this.snapshotKey) throw new Error("Session snapshot encryption key is unavailable");
    const encoded = JSON.stringify(snapshot);
    if (Buffer.byteLength(encoded) > 25 * 1024 * 1024) throw new ResponseStateError("Session configuration exceeds 25 MiB", 413);
    return encryptSecret(encoded, this.snapshotKey);
  }

  private decodeSnapshot(secret: StoredResponse["serviceSnapshotSecret"]): ServiceSnapshot | undefined {
    if (!secret) return undefined;
    if (!this.snapshotKey) throw new Error("Session snapshot encryption key is unavailable");
    return JSON.parse(decryptSecret(secret, this.snapshotKey)) as ServiceSnapshot;
  }

  responseSnapshot(id: string, tokenId: number): ServiceSnapshot | undefined {
    const row = this.response(id, tokenId);
    if (!row) throw new ResponseStateError("Response not found");
    return this.decodeSnapshot(row.serviceSnapshotSecret);
  }

  conversationSnapshot(id: string, tokenId: number): ServiceSnapshot | undefined {
    return this.decodeSnapshot(this.requireConversation(id, tokenId).serviceSnapshotSecret);
  }

  hasConversationResponses(id: string, tokenId: number): boolean {
    this.requireConversation(id, tokenId);
    return !!this.db.select({ id: storedResponses.id }).from(storedResponses).where(and(
      eq(storedResponses.conversationId, id), eq(storedResponses.tokenId, tokenId),
    )).get();
  }

  private expired(touchedAt: number): boolean {
    const ttl = this.retentionMs();
    return ttl > 0 && touchedAt <= this.now() - ttl;
  }

  response(id: string, tokenId: number): StoredResponse | undefined {
    const row = this.db.select().from(storedResponses).where(and(eq(storedResponses.id, id), eq(storedResponses.tokenId, tokenId))).get();
    return row && (!this.expired(row.touchedAt) || RUNNING.includes(row.status as "queued")) ? row : undefined;
  }

  /** Hot path for streaming: never deserialize the conversation snapshot just to check ownership. */
  state(id: string, tokenId: number): Pick<StoredResponse, "id" | "status" | "touchedAt"> | undefined {
    const row = this.db.select({ id: storedResponses.id, status: storedResponses.status, touchedAt: storedResponses.touchedAt }).from(storedResponses).where(and(eq(storedResponses.id, id), eq(storedResponses.tokenId, tokenId))).get();
    return row && (!this.expired(row.touchedAt) || RUNNING.includes(row.status as "queued")) ? row : undefined;
  }

  conversation(id: string, tokenId: number): Conversation | undefined {
    const row = this.db.select().from(responseConversations).where(and(eq(responseConversations.id, id), eq(responseConversations.tokenId, tokenId))).get();
    if (!row || !this.expired(row.touchedAt)) return row;
    const active = this.db.select({ id: storedResponses.id }).from(storedResponses).where(and(eq(storedResponses.conversationId, id), eq(storedResponses.tokenId, tokenId), inArray(storedResponses.status, [...RUNNING]))).get();
    return active ? row : undefined;
  }

  private requireConversation(id: string, tokenId: number): Conversation {
    const row = this.conversation(id, tokenId);
    if (!row) throw new ResponseStateError("Conversation not found");
    return row;
  }

  private assertIdle(id: string, tokenId: number): void {
    const active = this.db.select({ id: storedResponses.id }).from(storedResponses).where(and(
      eq(storedResponses.conversationId, id), eq(storedResponses.tokenId, tokenId), inArray(storedResponses.status, [...RUNNING]),
    )).get();
    if (active) throw new ResponseStateError("Conversation already has an active response", 409);
  }

  private itemBytes(conversationId: string): number {
    return this.db.select({ bytes: sql<number>`coalesce(sum(length(cast(${conversationItems.item} as blob))), 0)` }).from(conversationItems)
      .where(eq(conversationItems.conversationId, conversationId)).get()?.bytes ?? 0;
  }

  /** Refuse client-supplied items a conversation could never replay anyway. */
  private assertRoom(storedBytes: number, items: WireItem[]): void {
    if (storedBytes + Buffer.byteLength(JSON.stringify(items)) > MAX_HISTORY_CONTEXT_BYTES) throw new ResponseStateError(CONTEXT_LIMIT_MESSAGE, 413);
  }

  createConversation(tokenId: number, metadata: Record<string, string>, items: WireItem[] = []): Conversation {
    this.assertRoom(0, items);
    return this.db.transaction(() => {
      const held = this.db.select({ count: sql<number>`count(*)` }).from(responseConversations).where(eq(responseConversations.tokenId, tokenId)).get();
      if ((held?.count ?? 0) >= MAX_CONVERSATIONS_PER_KEY) throw new ResponseStateError("Too many conversations for this API key; delete some first", 429);
      const row = this.db.insert(responseConversations).values({ id: genId("conv"), tokenId, metadata, touchedAt: this.now() }).returning().get();
      this.insertItems(row.id, items);
      return row;
    });
  }

  updateConversation(id: string, tokenId: number, metadata: Record<string, string>): Conversation {
    this.requireConversation(id, tokenId);
    return this.db.update(responseConversations).set({ metadata, touchedAt: this.now() }).where(and(eq(responseConversations.id, id), eq(responseConversations.tokenId, tokenId))).returning().get();
  }

  deleteConversation(id: string, tokenId: number): void {
    this.requireConversation(id, tokenId);
    this.assertIdle(id, tokenId);
    this.db.delete(responseConversations).where(and(eq(responseConversations.id, id), eq(responseConversations.tokenId, tokenId))).run();
  }

  private insertItems(conversationId: string, items: WireItem[]): WireItem[] {
    return items.map(value => {
      const id = typeof value.id === "string" && value.id ? value.id : genId("item");
      const item = { ...value, id };
      this.db.insert(conversationItems).values({ id, conversationId, item }).run();
      return item;
    });
  }

  appendItems(id: string, tokenId: number, items: WireItem[]): WireItem[] {
    return this.db.transaction(() => {
      this.requireConversation(id, tokenId);
      this.assertIdle(id, tokenId);
      this.assertRoom(this.itemBytes(id), items);
      const inserted = this.insertItems(id, items);
      this.db.update(responseConversations).set({ revision: sql`${responseConversations.revision} + 1`, touchedAt: this.now() }).where(eq(responseConversations.id, id)).run();
      return inserted.map(publicHistoryItem);
    });
  }

  items(id: string, tokenId: number, options: { after?: string; order?: "asc" | "desc"; limit?: number } = {}): { data: WireItem[]; has_more: boolean } {
    this.requireConversation(id, tokenId);
    const limit = options.limit ?? 20;
    const order = options.order ?? "desc";
    const conditions = [eq(conversationItems.conversationId, id)];
    if (options.after) {
      const cursor = this.db.select().from(conversationItems).where(and(eq(conversationItems.conversationId, id), eq(conversationItems.id, options.after))).get();
      if (!cursor) throw new ResponseStateError("Item cursor not found", 400);
      conditions.push(order === "asc" ? gt(conversationItems.sequence, cursor.sequence) : lt(conversationItems.sequence, cursor.sequence));
    }
    const rows = this.db.select().from(conversationItems).where(and(...conditions)).orderBy(order === "asc" ? asc(conversationItems.sequence) : desc(conversationItems.sequence)).limit(limit + 1).all();
    return { data: rows.slice(0, limit).map(row => publicHistoryItem(row.item)), has_more: rows.length > limit };
  }

  allItems(id: string, tokenId: number): WireItem[] {
    this.requireConversation(id, tokenId);
    if (this.itemBytes(id) > MAX_HISTORY_CONTEXT_BYTES) throw new ResponseStateError(CONTEXT_LIMIT_MESSAGE, 413);
    const rows = this.db.select().from(conversationItems).where(eq(conversationItems.conversationId, id)).orderBy(asc(conversationItems.sequence)).all();
    const result = rows.map(row => row.item);
    if (Buffer.byteLength(JSON.stringify(result)) > MAX_HISTORY_CONTEXT_BYTES) throw new ResponseStateError(CONTEXT_LIMIT_MESSAGE, 413);
    return result;
  }

  item(id: string, tokenId: number, itemId: string): WireItem | undefined {
    this.requireConversation(id, tokenId);
    const item = this.db.select().from(conversationItems).where(and(eq(conversationItems.conversationId, id), eq(conversationItems.id, itemId))).get()?.item;
    return item ? publicHistoryItem(item) : undefined;
  }

  deleteItem(id: string, tokenId: number, itemId: string): void {
    this.db.transaction(() => {
      this.requireConversation(id, tokenId);
      this.assertIdle(id, tokenId);
      const result = this.db.delete(conversationItems).where(and(eq(conversationItems.conversationId, id), eq(conversationItems.id, itemId))).run();
      if (!result.changes) throw new ResponseStateError("Conversation item not found");
      this.db.update(responseConversations).set({ revision: sql`${responseConversations.revision} + 1`, touchedAt: this.now() }).where(eq(responseConversations.id, id)).run();
    });
  }

  /** Reserve a conversation BEFORE model/tool execution so competing turns cannot both cause effects. */
  createResponse(input: Omit<ResponseInsert, "touchedAt" | "serviceSnapshotSecret">, conversationRevision?: number, snapshot?: ServiceSnapshot): StoredResponse {
    if (this.maintenance) throw new ResponseStateError("Response state is being restored", 503);
    const snapshotSecret = snapshot ? this.encodeSnapshot(snapshot) : undefined;
    return this.db.transaction(() => {
      let retainedSnapshot = snapshotSecret;
      if (input.conversationId) {
        const conversation = this.requireConversation(input.conversationId, input.tokenId);
        if (conversationRevision !== undefined && conversation.revision !== conversationRevision) throw new ResponseStateError("Conversation changed while preparing this response", 409);
        this.assertIdle(input.conversationId, input.tokenId);
        // A conversation's first accepted turn fixes its configuration even
        // when that individual response uses store:false or is later deleted.
        retainedSnapshot = conversation.serviceSnapshotSecret ?? snapshotSecret;
        this.db.update(responseConversations).set({ touchedAt: this.now(), ...(retainedSnapshot ? { serviceSnapshotSecret: retainedSnapshot } : {}) }).where(eq(responseConversations.id, input.conversationId)).run();
      }
      return this.db.insert(storedResponses).values({ ...input, serviceSnapshotSecret: retainedSnapshot, touchedAt: this.now() }).returning().get();
    });
  }

  beginRestore(): void {
    if (this.maintenance || this.db.select({ id: storedResponses.id }).from(storedResponses).where(inArray(storedResponses.status, [...RUNNING])).get()) throw new ResponseStateError("Wait for active responses before restoring", 409);
    this.maintenance = true;
  }
  endRestore(): void { this.maintenance = false; }

  touchResponse(id: string, tokenId: number): void {
    if (!this.response(id, tokenId)) throw new ResponseStateError("Response not found");
    this.db.update(storedResponses).set({ touchedAt: this.now() }).where(and(eq(storedResponses.id, id), eq(storedResponses.tokenId, tokenId))).run();
  }

  /** Claim/publish one retained private instance across its saved copies. The
   * transaction re-reads authoritative state so stale concurrent forks cannot
   * dispatch the same operation. No public name or caller result is authority. */
  recordPendingTool(id: string, tokenId: number, call: ToolUsePart, result?: ToolResultPart): void {
    const marker = call.hydrogenTool;
    if (!marker?.instanceId || marker.id == null) throw new ResponseStateError("The retained tool call has no exact saved identity", 409);
    this.db.transaction(() => {
      const current = this.response(id, tokenId);
      if (!current || !result && !RUNNING.includes(current.status as "queued")) throw new ResponseStateError("Response is no longer active", 409);
      const rows = this.db.select().from(storedResponses).where(and(eq(storedResponses.tokenId, tokenId), sql`exists (
        select 1 from json_each(${storedResponses.history}) m, json_each(m.value, '$.content') p
        where json_extract(p.value, '$.type') = 'tool_use' and json_extract(p.value, '$.hydrogenTool.instanceId') = ${marker.instanceId}
      )`)).all();
      const items = this.db.select({ sequence: conversationItems.sequence, conversationId: conversationItems.conversationId, item: conversationItems.item }).from(conversationItems)
        .innerJoin(responseConversations, eq(responseConversations.id, conversationItems.conversationId))
        .where(and(eq(responseConversations.tokenId, tokenId), sql`exists (
          select 1 from json_each(${conversationItems.item}, '$.__hydrogenCanonicalMessages') m, json_each(m.value, '$.content') p
          where json_extract(p.value, '$.type') = 'tool_use' and json_extract(p.value, '$.hydrogenTool.instanceId') = ${marker.instanceId}
        )`)).all();
      const histories = [...rows.map(row => row.history), ...items.map(item => historyMessages([item.item]))];
      const matches = histories.flatMap(history => history.flatMap(message => message.content)).filter((part): part is ToolUsePart => part.type === "tool_use"
        && part.hydrogenTool?.instanceId === marker.instanceId);
      if (matches.some(part => part.id !== call.id || !sameToolProvenance(part.hydrogenTool, marker) || !isDeepStrictEqual(part.input, call.input))) {
        throw new ResponseStateError("The retained tool instance does not match its saved owner or arguments", 409);
      }
      if (!matches.length || !rows.some(row => row.id === id)) throw new ResponseStateError("The retained tool instance is not owned by this response", 409);
      if (result) {
        if (!sameToolProvenance(result.hydrogenTool, marker) || result.toolUseId !== call.id
          || !matches.some(part => part.hydrogenTool?.execution === "started" && part.hydrogenTool.claimedBy === id)
          || matches.some(part => part.hydrogenTool?.execution && part.hydrogenTool.claimedBy !== id)) {
          throw new ResponseStateError("The retained tool claim does not belong to this response", 409);
        }
      } else if (matches.some(part => part.hydrogenTool?.execution)) {
        throw new ResponseStateError("The retained tool instance has already been claimed; its outcome cannot be replayed", 409);
      }
      marker.claimedBy = id;
      const update = (history: Message[], includeResult = true): Message[] => {
        const next = structuredClone(history);
        for (const message of next) for (const part of message.content) if (part.type === "tool_use"
          && sameToolProvenance(part.hydrogenTool, marker) && isDeepStrictEqual(part.input, call.input)) {
          part.hydrogenTool = { ...part.hydrogenTool!, execution: result ? "completed" : "started", claimedBy: id };
        }
        if (result && includeResult && !next.some(message => message.content.some(part => part.type === "tool_result" && sameToolProvenance(part.hydrogenTool, marker)))) {
          next.push({ role: "user", content: [structuredClone(result)] });
        }
        if (Buffer.byteLength(JSON.stringify(next)) > MAX_HISTORY_CONTEXT_BYTES) throw new ResponseStateError("Response history exceeds 25 MiB", 413);
        return next;
      };
      for (const row of rows) this.db.update(storedResponses).set({ history: update(row.history) })
        .where(and(eq(storedResponses.id, row.id), eq(storedResponses.tokenId, tokenId))).run();
      for (const item of items) this.db.update(conversationItems).set({ item: withHistoryMessages(item.item, update(historyMessages([item.item]), false)) })
        .where(eq(conversationItems.sequence, item.sequence)).run();
      if (result) for (const conversationId of new Set(items.map(item => item.conversationId))) {
        const presented = this.allItems(conversationId, tokenId).flatMap(privateHistoryMessages).some(message => message.content.some(part => part.type === "tool_result"
          && sameToolProvenance(part.hydrogenTool, marker)));
        if (!presented) this.insertItems(conversationId, historyItems([{ role: "user", content: [result] }]));
      }
    });
  }

  /** Terminal transitions are conditional: a late completion can never overwrite cancellation. */
  transition(id: string, tokenId: number, status: StoredResponse["status"], response: WireItem, history?: Message[], append?: WireItem[]): StoredResponse | undefined {
    return this.db.transaction(() => {
      const current = this.response(id, tokenId);
      if (!current || !RUNNING.includes(current.status as "queued")) return undefined;
      const row = this.db.update(storedResponses).set({ status, response: { ...response, id, status }, ...(history ? { history } : {}), touchedAt: this.now() }).where(and(
        eq(storedResponses.id, id), eq(storedResponses.tokenId, tokenId), inArray(storedResponses.status, [...RUNNING]),
      )).returning().get();
      if (row && row.conversationId && append?.length) {
        // Pending receipts were published durably before model/events. Avoid
        // appending their second presentation copy at final completion.
        const receipts = new Set(this.allItems(row.conversationId, tokenId).flatMap(privateHistoryMessages).flatMap(message => message.content)
          .filter((part): part is ToolResultPart => part.type === "tool_result" && !!part.hydrogenTool?.instanceId).map(part => part.hydrogenTool!.instanceId));
        this.insertItems(row.conversationId, append.filter(item => !privateHistoryMessages(item).some(message => message.content.some(part => part.type === "tool_result"
          && !!part.hydrogenTool?.instanceId && receipts.has(part.hydrogenTool.instanceId)))));
        this.db.update(responseConversations).set({ revision: sql`${responseConversations.revision} + 1`, touchedAt: this.now() }).where(eq(responseConversations.id, row.conversationId)).run();
      }
      return row;
    });
  }

  deleteResponse(id: string, tokenId: number): void {
    const row = this.response(id, tokenId);
    if (!row) throw new ResponseStateError("Response not found");
    if (RUNNING.includes(row.status as "queued")) throw new ResponseStateError("Cancel the active response before deleting it", 409);
    this.db.delete(storedResponses).where(and(eq(storedResponses.id, id), eq(storedResponses.tokenId, tokenId))).run();
  }

  addEvent(id: string, tokenId: number, event: WireItem): WireItem {
    if (!this.state(id, tokenId)) throw new ResponseStateError("Response not found");
    const row = this.db.insert(responseEvents).values({ responseId: id, event }).returning().get();
    return { ...event, sequence_number: row.sequence };
  }

  events(id: string, tokenId: number, after = -1): WireItem[] {
    if (!this.state(id, tokenId)) throw new ResponseStateError("Response not found");
    return this.db.select().from(responseEvents).where(and(eq(responseEvents.responseId, id), gt(responseEvents.sequence, after))).orderBy(asc(responseEvents.sequence)).limit(200).all().map(row => ({ ...row.event, sequence_number: row.sequence }));
  }

  /** Startup recovery never repeats a tool operation whose external outcome may be unknown. */
  failInterrupted(): number {
    const rows = this.db.select().from(storedResponses).where(inArray(storedResponses.status, [...RUNNING])).all();
    for (const row of rows) {
      const failed = this.transition(row.id, row.tokenId, "failed", { ...row.response, error: { code: "server_restarted", message: "The server restarted before this response completed; external tool operations were not replayed." } });
      if (row.response.store === false) this.deleteResponse(row.id, row.tokenId);
      else if (failed) this.addEvent(row.id, row.tokenId, { type: "response.failed", response: failed.response });
    }
    return rows.length;
  }

}
