import { afterEach, describe, expect, it, vi } from "vitest";
import { randomBytes, randomUUID, createHmac } from "node:crypto";
import type { Db } from "@autoflow/db";
import { buildApp } from "../src/app.js";
import { exprEnv, parseEnv } from "../src/env.js";
import { signAccessToken } from "../src/util/auth.js";
import { unsealSecret } from "../src/util/secrets.js";
import { rateLimit } from "../src/routes/auth.js";
import { enqueueJob, claimJobs, finishJob, assertLease, LeaseLostError, recoverStuckJobs } from "../src/jobs/queue.js";
const env = () => parseEnv({ DATABASE_URL: "postgres://test:test@localhost:5432/test", JWT_SECRET: randomBytes(48).toString("base64"),
  ENCRYPTION_KEY: randomBytes(32).toString("base64"), WEB_ORIGIN: "https://web.example.test", GITHUB_WEBHOOK_SECRET: randomBytes(48).toString("base64") });
const open: Array<Awaited<ReturnType<typeof buildApp>>> = [];
afterEach(async () => { await Promise.all(open.splice(0).map((a) => a.close())); });
interface Chain { [method: string]: ReturnType<typeof vi.fn> }
function query(result: unknown[]) {
  const q: Record<string, ReturnType<typeof vi.fn>> = {};
  for (const method of ["from", "innerJoin", "where", "orderBy", "for", "set", "values", "returning", "limit", "then"]) q[method] = vi.fn();
  q.limit.mockImplementation(async () => result);
  q.returning.mockImplementation(async () => result);
  for (const method of ["from", "innerJoin", "where", "orderBy", "for", "set", "values"]) q[method].mockImplementation(() => q);
  q.then.mockImplementation((resolve: (r: unknown[]) => unknown, reject: (e: unknown) => unknown) => Promise.resolve(result).then(resolve, reject));
  return q as unknown as Chain;
}
async function appWith(db: object, e = env()) { const app = await buildApp({ db: db as Db, env: e }); open.push(app); return { app, env: e }; }
async function authorized(role: string, selections: unknown[][] = [], extra: object = {}) {
  const e = env(); const userId = randomUUID(), workspaceId = randomUUID(), sessionId = randomUUID();
  const results = [[{ role }], ...selections];
  const db = { select: vi.fn(() => query(results.shift() ?? [])), ...extra };
  const { app } = await appWith(db, e);
  const token = await signAccessToken(e, { userId, workspaceId, role: "owner", sessionId });
  return { app, db, e, workspaceId, userId, token, headers: { authorization: `Bearer ${token}` } };
}
const cleanDefinition = {
  schema: "autoflow.workflow/v1", name: "Clean", version: 1, settings: { executionMode: "sequential" },
  nodes: [
    { key: "t", type: "trigger.manual", name: "T", position: { x: 0, y: 0 }, config: {} },
    { key: "s", type: "logic.set", name: "S", position: { x: 1, y: 0 }, config: { value: 1 } },
  ],
  edges: [{ id: "e1", source: "t", target: "s" }],
};
describe("API startup and request boundaries", () => {
  it("fails closed for missing required environment without echoing values", () => {
    expect(() => parseEnv({ JWT_SECRET: "do-not-print-this-value" })).toThrow(/Invalid API configuration/);
    try { parseEnv({ JWT_SECRET: "do-not-print-this-value" }); } catch (e) { expect(String(e)).not.toContain("do-not-print-this-value"); }
    expect(() => parseEnv({ ...env(), BOOTSTRAP_ENABLED: "true" })).toThrow(/BOOTSTRAP_TOKEN/);
  });
  it("validates and exposes the public HTTP egress allowlist to the engine", () => {
    expect(() => parseEnv({ ...env(), AUTOFLOW_HTTP_ALLOWED_HOSTS: "api.example.test, bad host" })).toThrow(/AUTOFLOW_HTTP_ALLOWED_HOSTS/);
    const e = parseEnv({ ...env(), AUTOFLOW_HTTP_ALLOWED_HOSTS: "api.example.test:8443,hooks.example.test" });
    expect(exprEnv(e)).toEqual({ WEB_ORIGIN: "https://web.example.test", AUTOFLOW_HTTP_ALLOWED_HOSTS: "api.example.test:8443,hooks.example.test" });
    expect(exprEnv(env())).toEqual({ WEB_ORIGIN: "https://web.example.test", AUTOFLOW_HTTP_ALLOWED_HOSTS: "" });
  });
  it("serves health without touching DB and protects private routes", async () => {
    const select = vi.fn(() => { throw new Error("must not query"); }); const { app } = await appWith({ select });
    expect((await app.inject({ url: "/health" })).json()).toEqual({ ok: true });
    expect((await app.inject({ url: "/crm/contacts" })).statusCode).toBe(401);
    expect(select).not.toHaveBeenCalled();
  });
  it("bootstrap is disabled by default and requires explicit setup token before any transaction", async () => {
    const { app } = await appWith({});
    expect((await app.inject({ method: "POST", url: "/auth/bootstrap", payload: {} })).statusCode).toBe(404);
    const e = { ...env(), BOOTSTRAP_ENABLED: "true" as const, BOOTSTRAP_TOKEN: randomBytes(32).toString("hex") };
    const transaction = vi.fn(); const guarded = await appWith({ transaction }, e); open.push(guarded.app);
    expect((await guarded.app.inject({ method: "POST", url: "/auth/bootstrap", payload: {} })).statusCode).toBe(401);
    expect(transaction).not.toHaveBeenCalled();
  });
  it("requires trusted origin for refresh/logout even when cookie exists", async () => {
    const { app } = await appWith({});
    for (const url of ["/auth/refresh", "/auth/logout"]) expect((await app.inject({ method: "POST", url, headers: { origin: "https://evil.example.test", cookie: "autoflow_refresh=unused" } })).statusCode).toBe(403);
    expect((await app.inject({ method: "POST", url: "/auth/refresh", headers: { origin: env().WEB_ORIGIN } })).statusCode).toBe(401);
  });
  it("returns opaque errors rather than database diagnostics", async () => {
    const { app } = await appWith({ execute: vi.fn(async () => { throw new Error("sensitive connection string"); }) });
    const response = await app.inject({ method: "POST", url: "/auth/login", headers: { origin: env().WEB_ORIGIN }, payload: { email: "test@example.test", password: "irrelevant" } });
    expect(response.statusCode).toBe(500); expect(response.body).not.toContain("sensitive");
  });
});
describe("membership authorization and validation", () => {
  it("does not trust a JWT role when membership was removed", async () => {
    const { app } = await appWith({ select: vi.fn(() => query([])) });
    const token = await signAccessToken(env(), { userId: randomUUID(), workspaceId: randomUUID(), role: "owner", sessionId: randomUUID() });
    expect((await app.inject({ url: "/crm/contacts", headers: { authorization: `Bearer ${token}` } })).statusCode).toBe(403);
  });
  it("rejects viewer writes even if token was created with owner role", async () => {
    const { app, headers } = await authorized("viewer");
    expect((await app.inject({ method: "POST", url: "/crm/contacts", headers, payload: { firstName: "A" } })).statusCode).toBe(403);
  });
  it("rejects invalid contact fields before persistence", async () => {
    const insert = vi.fn(); const { app, headers } = await authorized("editor", [], { insert });
    expect((await app.inject({ method: "POST", url: "/crm/contacts", headers, payload: { firstName: "A", ownerId: randomUUID() } })).statusCode).toBe(400);
    expect(insert).not.toHaveBeenCalled();
  });
  it("does not allow editors to create workflows or credentials", async () => {
    const { app, headers } = await authorized("editor");
    expect((await app.inject({ method: "POST", url: "/workflows", headers, payload: {} })).statusCode).toBe(403);
    expect((await app.inject({ method: "POST", url: "/credentials", headers, payload: {} })).statusCode).toBe(403);
  });
  it("seals credentials without invoking decrypt or returning secrets", async () => {
    let stored: Record<string, unknown> = {};
    const insert = vi.fn(() => ({ values: (value: Record<string, unknown>) => { stored = value; return { returning: async () => [{ id: randomUUID(), name: value.name, type: value.type }] }; } }));
    const { app, headers, e } = await authorized("owner", [], { insert });
    const pat = randomBytes(32).toString("hex");
    const response = await app.inject({ method: "POST", url: "/credentials", headers, payload: { name: "Test", type: "github_pat", secret: { pat } } });
    expect(response.statusCode).toBe(201); expect(response.body).not.toContain(pat);
    expect(await unsealSecret(e.ENCRYPTION_KEY, stored.sealed as string)).toEqual({ pat });
    const botToken = `${Math.floor(Math.random() * 899999) + 100000}:${randomBytes(24).toString("base64url")}`;
    const tgResponse = await app.inject({ method: "POST", url: "/credentials", headers, payload: { name: "Bot", type: "telegram_bot", secret: { token: botToken } } });
    expect(tgResponse.statusCode).toBe(201); expect(tgResponse.body).not.toContain(botToken);
    const sealedTg = await unsealSecret(e.ENCRYPTION_KEY, stored.sealed as string);
    expect(sealedTg.token).toBe(botToken);
    expect(typeof sealedTg.webhookSecret).toBe("string");
    expect((sealedTg.webhookSecret as string).length).toBeGreaterThanOrEqual(32);
  });
  it("does not pretend a payment integration exists", async () => {
    const { app, headers } = await authorized("owner");
    expect((await app.inject({ method: "POST", url: "/payments/link", headers, payload: {} })).statusCode).toBe(501);
  });
});
describe("activation safety via core contract", () => {
  it("rejects activation of unsupported imports with core issues", async () => {
    const wfRow = { id: randomUUID(), status: "draft", version: 1, workspaceId: randomUUID(), definition: {
      ...cleanDefinition, nodes: [...cleanDefinition.nodes, { key: "u", type: "action.unsupported", name: "U", position: { x: 2, y: 0 }, config: {} }] } };
    const tx = { select: vi.fn(() => query([wfRow])), update: vi.fn(() => query([])), execute: vi.fn(async () => []) };
    const { app, headers } = await authorized("owner", [], { transaction: vi.fn(async (fn: (tx: object) => Promise<unknown>) => fn(tx)) });
    const response = await app.inject({ method: "POST", url: `/workflows/${wfRow.id}/activate`, headers, payload: {} });
    expect(response.statusCode).toBe(422);
    expect(response.json()).toMatchObject({ error: "activation_blocked" });
    expect(response.json().issues.join(" ")).toContain("Unsupported node u");
    expect(tx.update).not.toHaveBeenCalled();
  });
  it("imported definitions report safety instead of being auto-activated", async () => {
    const insert = vi.fn(); const { app, headers } = await authorized("owner", [], { insert, transaction: vi.fn(async (fn: (tx: object) => Promise<unknown>) => fn({ insert, execute: vi.fn(async () => []), select: vi.fn(() => query([])), delete: vi.fn() })) });
    const response = await app.inject({ method: "POST", url: "/workflows/import", headers, payload: { save: false, json: { nodes: [{ parameters: {}, name: "Start", type: "n8n-nodes-base.start", typeVersion: 1, position: [0, 0] }], connections: {} } } });
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.workflowId).toBeNull();
    expect(body.safety).toHaveProperty("safeToActivate");
    expect(Array.isArray(body.safety.reasons)).toBe(true);
    expect(insert).not.toHaveBeenCalled();
  });
});
describe("raw GitHub HMAC and webhook registration", () => {
  it("accepts exact raw bytes including whitespace; reserialized JSON signature fails", async () => {
    const { app, env: e } = await appWith({}); const raw = '{  "zen": "test",\n "x": 1 }';
    const headers = { "content-type": "application/json", "x-github-event": "ping",
      "x-hub-signature-256": `sha256=${createHmac("sha256", e.GITHUB_WEBHOOK_SECRET).update(raw).digest("hex")}` };
    expect((await app.inject({ method: "POST", url: "/hooks/github", headers, payload: raw })).statusCode).toBe(200);
    headers["x-hub-signature-256"] = `sha256=${createHmac("sha256", e.GITHUB_WEBHOOK_SECRET).update(JSON.stringify(JSON.parse(raw))).digest("hex")}`;
    expect((await app.inject({ method: "POST", url: "/hooks/github", headers, payload: raw })).statusCode).toBe(401);
  });
  it("registers Telegram route and rejects absent/cross-tenant credentials", async () => {
    const select = vi.fn().mockImplementationOnce(() => query([{ node: { type: "trigger.telegram", credentialId: randomUUID(), key: "tg", config: {} }, workflow: { id: randomUUID(), workspaceId: randomUUID() } }]))
      .mockImplementationOnce(() => query([]));
    const { app } = await appWith({ select });
    expect((await app.inject({ method: "POST", url: "/hooks/telegram/telegram-hook-path", payload: { update_id: 1 } })).statusCode).toBe(401);
  });
});
describe("postgres-js result arrays and queue ownership", () => {
  it("uses array results for rate limiting, including limit exceeded", async () => {
    const execute = vi.fn(async () => [{ hits: 11 }]);
    expect(await rateLimit({ execute } as unknown as Db, "test", 10, 60)).toBe(false);
  });
  it("uses array results for enqueue, claim and recovery", async () => {
    const execute = vi.fn().mockResolvedValueOnce([{ id: 42 }]).mockResolvedValueOnce([{ id: 42, execution_id: randomUUID(), workspace_id: randomUUID(), type: "run_execution", payload: {}, attempts: 2, max_attempts: 3 }]).mockResolvedValueOnce([{ id: 42 }]);
    const db = { execute } as unknown as Db;
    expect(await enqueueJob(db, { type: "test" })).toEqual({ id: 42, duplicate: false });
    const [job] = await claimJobs(db, "worker", 1);
    expect(job).toMatchObject({ id: 42, attempts: 2, workerId: "worker" });
    expect(await recoverStuckJobs(db)).toBe(1);
  });
  it("fences stale claimants and does not acknowledge another lease", async () => {
    const db = { execute: vi.fn(async () => []) } as unknown as Db;
    const job = { id: 1, workerId: "stale", attempts: 1, maxAttempts: 3, executionId: randomUUID(), workspaceId: randomUUID(), type: "run_execution", payload: {} };
    await expect(assertLease(db, job)).rejects.toBeInstanceOf(LeaseLostError);
    expect(await finishJob(db, job, "completed")).toBe(false);
  });
});
