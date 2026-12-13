import type { FastifyReply, FastifyRequest } from "fastify";
import { SESSION_COOKIE, verifySession, type SessionPayload } from "./session";
import type { UserRepo } from "../persistence/userRepo";
import type { Token } from "../db/schema";

declare module "fastify" {
  interface FastifyRequest {
    user?: SessionPayload;
    clientToken?: Token;
    quotaLease?: import("./quotaLease").QuotaLease;
  }
}

/**
 * onRequest hook factory (it must run BEFORE the body is read, so an
 * unauthenticated caller cannot make the server buffer and parse a large body):
 * require a valid dashboard session cookie. The JWT proves
 * identity, but its role/enabled claims may be stale or forged, so the live user
 * is re-fetched (the DB is the source of truth for authorization). The user repo
 * is injected.
 *
 * `sessionFloorMs` returns an instance-wide cutoff: any session issued before it
 * is rejected even if otherwise valid. A restore replaces the whole users table,
 * so a still-valid JWT would otherwise rebind by uid to whatever account now
 * holds that id -- bumping the floor invalidates every session at once.
 */
export function requireSession(users: UserRepo, sessionFloorMs: () => number = () => 0) {
  return async (req: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const raw = req.cookies?.[SESSION_COOKIE];
    const session = raw ? verifySession(raw) : null;
    if (!session) {
      await reply.code(401).send({ error: "unauthorized" });
      return;
    }
    // jwt iat is whole seconds. Kill every session issued in the floor's second
    // or earlier (<=, not <): a restore and a victim's login can fall in the same
    // second, and the security guarantee is that NO pre-restore session survives.
    // The floor is 0 until a restore sets it, so live sessions are untouched.
    const floorSec = Math.floor(sessionFloorMs() / 1000);
    if (floorSec > 0 && (session.iat == null || session.iat <= floorSec)) {
      await reply.code(401).send({ error: "session expired, please sign in again" });
      return;
    }
    const user = users.get(session.uid);
    if (!user || !user.enabled) {
      await reply.code(401).send({ error: "unauthorized" });
      return;
    }
    if (session.version !== users.sessionVersion(user)) {
      await reply.code(401).send({ error: "session expired, please sign in again" });
      return;
    }
    if (user.mustChangePassword || session.passwordChangeOnly) {
      const route = req.routeOptions.url;
      if (!user.mustChangePassword || !["/admin/api/me", "/admin/api/change-password", "/admin/api/logout"].includes(route ?? "")) {
        await reply.code(403).send({ error: "password change required" });
        return;
      }
    }
    req.user = { ...session, uid: user.id, username: user.username, role: user.role };
  };
}
