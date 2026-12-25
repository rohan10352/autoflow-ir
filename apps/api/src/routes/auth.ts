import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { and, asc, eq, gt, isNull, sql } from "drizzle-orm";
import { users, workspaces, workspaceMembers, sessions, auditLogs, type Db } from "@autoflow/db";
import { z } from "zod";
import { hashPassword, verifyPassword, sha256Hex, randomToken, safeEqual } from "../util/secrets.js";
import { signAccessToken } from "../util/auth.js";
import { ApiError, assert, rows, uuid, name } from "../util/validation.js";
const COOKIE = "autoflow_refresh";
const DAY = 86400;
export async function rateLimit(db: Pick<Db, "execute">, key: string, limit: number, seconds: number): Promise<boolean> {
  const result = await db.execute(sql`
    insert into rate_limits (key, window_start, hits, expires_at)
    values (${key}, now(), 1, now() + ${seconds} * interval '1 second')
    on conflict (key) do update set
      hits = case when rate_limits.expires_at > now() then rate_limits.hits + 1 else 1 end,
      window_start = case when rate_limits.expires_at > now() then rate_limits.window_start else now() end,
      expires_at = case when rate_limits.expires_at > now() then rate_limits.expires_at else now() + ${seconds} * interval '1 second' end
    returning hits`);
  const hit = Number(rows<{ hits: number }>(result)[0]?.hits);
  return Number.isFinite(hit) && hit <= limit;
}
const loginBody = z.object({ email: z.string().trim().email().max(254).transform((s) => s.toLowerCase()), password: z.string().min(1).max(1024), workspaceId: uuid.optional() }).strict();
const bootstrapBody = loginBody.omit({ workspaceId: true }).extend({ password: z.string().min(12).max(1024), fullName: name, workspaceName: name.optional() });
function cookieOptions(app: FastifyInstance) {
  return { httpOnly: true, secure: app.env.WEB_ORIGIN.startsWith("https:"), sameSite: "strict" as const, path: "/auth", maxAge: 14 * DAY };
}
function checkOrigin(app: FastifyInstance, req: FastifyRequest) {
  if (req.headers.origin !== app.env.WEB_ORIGIN) throw new ApiError(403, "untrusted_origin");
}
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
async function sessionResponse(app: FastifyInstance, db: Tx, req: FastifyRequest, user: typeof users.$inferSelect, workspaceId?: string) {
  const [membership] = await db.select().from(workspaceMembers).where(and(eq(workspaceMembers.userId, user.id), workspaceId ? eq(workspaceMembers.workspaceId, workspaceId) : undefined))
    .orderBy(asc(workspaceMembers.createdAt), asc(workspaceMembers.workspaceId)).limit(1);
  assert(membership && ["owner", "admin", "editor", "viewer"].includes(membership.role), "workspace_access_denied", 403);
  const refresh = randomToken(32);
  const [session] = await db.insert(sessions).values({ userId: user.id, tokenHash: await sha256Hex(refresh), expiresAt: new Date(Date.now() + 14 * DAY * 1000),
    userAgent: req.headers["user-agent"]?.slice(0, 512) ?? null, ipHash: await sha256Hex(req.ip) }).returning({ id: sessions.id });
  assert(session, "session_creation_failed", 500);
  const accessToken = await signAccessToken(app.env, { userId: user.id, workspaceId: membership.workspaceId, role: membership.role, sessionId: session.id });
  return { refresh, data: { accessToken, workspaceId: membership.workspaceId, user: { id: user.id, email: user.email, fullName: user.fullName, role: membership.role } } };
}
export async function authRoutes(app: FastifyInstance): Promise<void> {
  app.post("/auth/bootstrap", async (req, reply) => {
    if (app.env.BOOTSTRAP_ENABLED !== "true" || !app.env.BOOTSTRAP_TOKEN) throw new ApiError(404, "not_found");
    const header = req.headers["x-setup-token"];
    if (typeof header !== "string" || !safeEqual(header, app.env.BOOTSTRAP_TOKEN)) throw new ApiError(401, "unauthorized");
    const body = bootstrapBody.parse(req.body);
    const passwordHash = await hashPassword(body.password);
    const result = await app.db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(1129070676, 1)`);
      const [present] = await tx.select({ id: users.id }).from(users).limit(1);
      if (present) throw new ApiError(409, "already_bootstrapped");
      const [user] = await tx.insert(users).values({ email: body.email, passwordHash, fullName: body.fullName, role: "admin" }).returning();
      const [ws] = await tx.insert(workspaces).values({ name: body.workspaceName ?? "My workspace", slug: "default" }).returning();
      assert(user && ws, "bootstrap_failed", 500);
      await tx.insert(workspaceMembers).values({ workspaceId: ws.id, userId: user.id, role: "owner" });
      await tx.insert(auditLogs).values({ workspaceId: ws.id, actorId: user.id, action: "auth.bootstrap", ip: req.ip });
      return sessionResponse(app, tx, req, user, ws.id);
    });
    reply.setCookie(COOKIE, result.refresh, cookieOptions(app));
    return reply.code(201).send(result.data);
  });
  app.post("/auth/login", async (req, reply) => {
    checkOrigin(app, req);
    if (!await rateLimit(app.db, `login:${await sha256Hex(req.ip)}`, 10, 60)) throw new ApiError(429, "rate_limited");
    const body = loginBody.parse(req.body);
    const [user] = await app.db.select().from(users).where(and(eq(users.email, body.email), eq(users.status, "active"), isNull(users.deletedAt))).limit(1);
    const valid = user ? await verifyPassword(body.password, user.passwordHash) : (await hashPassword(body.password), false);
    if (!user || !valid) throw new ApiError(401, "invalid_credentials");
    const result = await app.db.transaction(async (tx) => {
      await tx.update(users).set({ lastLoginAt: new Date() }).where(eq(users.id, user.id));
      return sessionResponse(app, tx, req, user, body.workspaceId);
    });
    reply.setCookie(COOKIE, result.refresh, cookieOptions(app));
    return result.data;
  });
  app.post("/auth/refresh", async (req, reply) => {
    checkOrigin(app, req);
    const body = z.object({ workspaceId: uuid.optional() }).strict().parse(req.body ?? {});
    const refresh = req.cookies[COOKIE];
    if (!refresh || refresh.length > 128) throw new ApiError(401, "invalid_refresh");
    const result = await app.db.transaction(async (tx) => {
      const [old] = await tx.update(sessions).set({ revokedAt: new Date() }).where(and(eq(sessions.tokenHash, await sha256Hex(refresh)), isNull(sessions.revokedAt), gt(sessions.expiresAt, new Date()))).returning();
      assert(old, "invalid_refresh", 401);
      const [user] = await tx.select().from(users).where(and(eq(users.id, old.userId), eq(users.status, "active"), isNull(users.deletedAt))).limit(1);
      assert(user, "invalid_refresh", 401);
      return sessionResponse(app, tx, req, user, body.workspaceId);
    });
    reply.setCookie(COOKIE, result.refresh, cookieOptions(app));
    return result.data;
  });
  app.post("/auth/logout", async (req, reply) => {
    checkOrigin(app, req);
    const token = req.cookies[COOKIE];
    if (token && token.length <= 128) await app.db.update(sessions).set({ revokedAt: new Date() }).where(and(eq(sessions.tokenHash, await sha256Hex(token)), isNull(sessions.revokedAt)));
    reply.clearCookie(COOKIE, { ...cookieOptions(app), maxAge: 0 });
    return reply.code(204).send();
  });
  app.get("/auth/me", { preHandler: [app.requireAuth] }, async (req) => {
    const [user] = await app.db.select({ id: users.id, email: users.email, fullName: users.fullName, locale: users.locale }).from(users).where(eq(users.id, req.auth!.userId)).limit(1);
    assert(user);
    return { user: { ...user, role: req.auth!.role, workspaceId: req.auth!.workspaceId } };
  });
}
