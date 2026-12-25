import { SignJWT, jwtVerify } from "jose";
import type { FastifyInstance, preHandlerHookHandler } from "fastify";
import { and, eq, gt, isNull } from "drizzle-orm";
import { sessions, users, workspaceMembers, type Db } from "@autoflow/db";
import type { Env } from "../env.js";
import { uuid } from "./validation.js";
export interface AuthUser { userId: string; workspaceId: string; role: string; sessionId: string }
const key = (s: string) => new TextEncoder().encode(s);
export async function signAccessToken(env: Env, user: AuthUser): Promise<string> {
  return new SignJWT({ ws: user.workspaceId, sid: user.sessionId })
    .setProtectedHeader({ alg: "HS256", typ: "JWT" }).setSubject(user.userId)
    .setIssuer("autoflow-api").setAudience("autoflow-web").setIssuedAt().setExpirationTime("15m").sign(key(env.JWT_SECRET));
}
export async function verifyAccessToken(env: Env, token: string): Promise<Omit<AuthUser, "role"> | null> {
  try {
    const { payload } = await jwtVerify(token, key(env.JWT_SECRET), { algorithms: ["HS256"], issuer: "autoflow-api", audience: "autoflow-web", requiredClaims: ["sub", "exp", "iat", "ws", "sid"] });
    if (![payload.sub, payload.ws, payload.sid].every((v) => uuid.safeParse(v).success)) return null;
    return { userId: payload.sub!, workspaceId: payload.ws as string, sessionId: payload.sid as string };
  } catch { return null; }
}
export function requireAuth(app: FastifyInstance): preHandlerHookHandler {
  return async (req, reply) => {
    const h = req.headers.authorization;
    const token = typeof h === "string" && h.startsWith("Bearer ") ? h.slice(7) : "";
    const claims = token ? await verifyAccessToken(app.env, token) : null;
    if (!claims) return reply.code(401).send({ error: "unauthorized" });
    const [member] = await app.db.select({ role: workspaceMembers.role }).from(workspaceMembers)
      .innerJoin(users, eq(users.id, workspaceMembers.userId))
      .innerJoin(sessions, and(eq(sessions.id, claims.sessionId), eq(sessions.userId, users.id)))
      .where(and(eq(workspaceMembers.userId, claims.userId), eq(workspaceMembers.workspaceId, claims.workspaceId),
        eq(users.status, "active"), isNull(users.deletedAt), isNull(sessions.revokedAt), gt(sessions.expiresAt, new Date()))).limit(1);
    if (!member || !["owner", "admin", "editor", "viewer"].includes(member.role)) return reply.code(403).send({ error: "workspace_access_denied" });
    req.auth = { ...claims, role: member.role };
  };
}
export function requireRoles(...roles: string[]): preHandlerHookHandler {
  return async (req, reply) => {
    if (!req.auth || !roles.includes(req.auth.role)) return reply.code(403).send({ error: "forbidden" });
  };
}
declare module "fastify" {
  interface FastifyInstance {
    env: Env; db: Db;
    requireAuth: preHandlerHookHandler;
    requireWrite: preHandlerHookHandler;
    requireAdmin: preHandlerHookHandler;
    decrypt(sealed: string): Promise<Record<string, unknown>>;
    seal(value: Record<string, unknown>): Promise<string>;
  }
  interface FastifyRequest { auth?: AuthUser; rawBody?: Buffer }
}
