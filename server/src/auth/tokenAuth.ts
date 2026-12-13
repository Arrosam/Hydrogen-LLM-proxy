import type { FastifyReply, FastifyRequest } from "fastify";
import type { Family } from "../core/format/family";
import { buildErrorBody } from "../core/proxy/errors";
import type { TokenRepo } from "../persistence/tokenRepo";

/** Extract a presented API key from either OpenAI or Anthropic style headers. */
export function extractPresentedToken(req: FastifyRequest): string | null {
  const auth = req.headers["authorization"];
  if (typeof auth === "string" && auth.toLowerCase().startsWith("bearer ")) {
    return auth.slice(7).trim();
  }
  const xApiKey = req.headers["x-api-key"];
  if (typeof xApiKey === "string" && xApiKey) return xApiKey.trim();
  return null;
}

/**
 * onRequest hook factory (header-only, so it runs before the body is read and
 * an unauthenticated caller cannot make the server buffer one): authenticate the client token and enforce enabled/expiry/
 * quota. Errors are returned in the client's wire format. The token repo is
 * injected (no global DB access).
 */
export function requireClientToken(tokens: TokenRepo, family: Family, enforceQuota = true) {
  return async (req: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const fail = (status: number, message: string) => reply.code(status).send(buildErrorBody(family, status, message));

    const presented = extractPresentedToken(req);
    if (!presented) return void (await fail(401, "Missing API key."));

    const token = tokens.authenticate(presented);
    if (!token || !token.enabled) return void (await fail(401, "Invalid API key."));

    const expiresAt = token.expiresAt instanceof Date ? token.expiresAt.getTime() : token.expiresAt;
    if (expiresAt != null && expiresAt < Date.now()) {
      return void (await fail(401, "API key has expired."));
    }
    if (enforceQuota && token.maxRequests != null && token.usedRequests >= token.maxRequests) {
      return void (await fail(429, "API key request quota exceeded."));
    }
    if (enforceQuota && token.maxTokens != null && token.usedTokens >= token.maxTokens) {
      return void (await fail(429, "Token usage quota exceeded."));
    }

    if (enforceQuota && (token.maxRequests != null || token.maxTokens != null)) {
      const lease = tokens.reserveQuota(token.id);
      if (lease === "requests" || lease === "tokens") return void (await fail(429, lease === "requests" ? "API key request quota exceeded." : "Token usage quota exhausted or reserved by an active request."));
      req.quotaLease = lease;
      reply.raw.once("finish", () => lease.release());
      reply.raw.once("close", () => lease.release());
    }
    req.clientToken = token;
  };
}
