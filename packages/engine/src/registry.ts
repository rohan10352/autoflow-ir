// Single-item DAG node handlers. Side effects are at-least-once across crashes;
// idempotencyKey is stable per execution/node but providers do not all honor it.
import { cloneData, isRecord, resolveConfig, buildScope, type WFNode } from "@autoflow/core";
import { crmContacts, crmDeals, crmPipelines, crmStages, type Db } from "@autoflow/db";
import { and, eq, ilike, or } from "drizzle-orm";
import { safeHttps } from "./http.js";
export interface NodeCtx {
  db: Db; env: Record<string, string>; workspaceId: string; executionId: string; node: WFNode;
  items: unknown[]; nodeOutputs: Record<string, unknown>; idempotencyKey: string;
  getCredential(credentialId: string, expectedType: "telegram_bot" | "github_pat"): Promise<Record<string, unknown> | null>;
  assertOwned(): Promise<void>; scope(): Record<string, unknown>;
}
export interface NodeResult { output?: unknown; port?: string | null; error?: string; waitSeconds?: number }
export type NodeHandler = (ctx: NodeCtx, config: Record<string, unknown>) => Promise<NodeResult>;
function string(v: unknown, name: string, max = 8192): string { if (typeof v !== "string" || !v || v.length > max) throw new Error(`${name} must be a nonempty string (max ${max})`); return v; }
function record(v: unknown, name: string): Record<string, unknown> { if (!isRecord(v)) throw new Error(`${name} must be an object`); return v; }
function finite(v: unknown, name: string): number { if (typeof v !== "number" || !Number.isFinite(v)) throw new Error(`${name} must be a finite number`); return v; }
function scalarText(v: unknown): string { if (v !== null && typeof v === "object") throw new Error("Expected scalar value"); return String(v ?? ""); }
const trigger: NodeHandler = async ctx => ({ output: ctx.items[0] ?? {} });
const OPS: Record<string, (l: unknown, r: unknown) => boolean> = Object.assign(Object.create(null), {
  equals: (l: unknown, r: unknown) => l === r, notEquals: (l: unknown, r: unknown) => l !== r,
  contains: (l: unknown, r: unknown) => Array.isArray(l) ? l.includes(r) : string(l, "left").includes(scalarText(r)),
  notContains: (l: unknown, r: unknown) => Array.isArray(l) ? !l.includes(r) : !string(l, "left").includes(scalarText(r)),
  startsWith: (l: unknown, r: unknown) => string(l, "left").startsWith(scalarText(r)), endsWith: (l: unknown, r: unknown) => string(l, "left").endsWith(scalarText(r)),
  isEmpty: (l: unknown) => l == null || l === "" || ((Array.isArray(l) || isRecord(l)) && Object.keys(l).length === 0),
  isNotEmpty: (l: unknown) => !(l == null || l === "" || ((Array.isArray(l) || isRecord(l)) && Object.keys(l).length === 0)),
  gt: (l: unknown, r: unknown) => finite(l, "left") > finite(r, "right"), gte: (l: unknown, r: unknown) => finite(l, "left") >= finite(r, "right"),
  lt: (l: unknown, r: unknown) => finite(l, "left") < finite(r, "right"), lte: (l: unknown, r: unknown) => finite(l, "left") <= finite(r, "right"),
});
function test(config: Record<string, unknown>): boolean { const op = string(config.op, "op"); if (!Object.hasOwn(OPS, op)) throw new Error(`Unsupported condition operator '${op}' (regex is intentionally unavailable)`); return OPS[op](config.left, config.right); }
const logicIf: NodeHandler = async (ctx, c) => ({ output: ctx.items[0] ?? {}, port: test(c) ? "true" : "false" });
const logicFilter: NodeHandler = async (ctx, c) => ({ output: ctx.items[0] ?? {}, port: test(c) ? "pass" : null });
const logicSwitch: NodeHandler = async (ctx, c) => {
  if (!Array.isArray(c.cases) || c.cases.length > 32) throw new Error("cases must be an array (max 32)");
  const i = c.cases.findIndex(x => record(x, "case").value === c.value);
  return { output: ctx.items[0] ?? {}, port: `out${i < 0 ? c.cases.length : i}` };
};
const logicSet: NodeHandler = async (ctx, c) => {
  const values = record(c.values ?? {}, "values");
  if (c.keepInput !== undefined && typeof c.keepInput !== "boolean") throw new Error("keepInput must be boolean");
  const input = c.keepInput === false ? {} : record(ctx.items[0] ?? {}, "set input");
  return { output: cloneData({ ...input, ...values }) };
};
const logicMerge: NodeHandler = async (ctx, c) => {
  if (c.mode !== undefined && c.mode !== "combine") throw new Error("Only deterministic object-combine merge is supported");
  const merged: Record<string, unknown> = Object.create(null);
  for (const item of ctx.items) for (const [k, v] of Object.entries(record(item, "merge input"))) {
    if (Object.hasOwn(merged, k)) throw new Error(`Conflicting merge key '${k}'; remap explicitly`); merged[k] = v;
  }
  return { output: merged };
};
const delay: NodeHandler = async (ctx, c) => {
  const seconds = finite(c.seconds, "seconds"); if (seconds < 0 || seconds > 604800) throw new Error("Delay must be 0..604800 seconds");
  return { output: ctx.items[0] ?? {}, ...(seconds ? { waitSeconds: seconds } : {}) };
};
const http: NodeHandler = async (ctx, c) => {
  const headers: Record<string, string> = Object.create(null);
  if (c.headers !== undefined) for (const [k, v] of Object.entries(record(c.headers, "headers"))) headers[k] = string(v, `header ${k}`);
  let body: string | undefined;
  if (c.body !== undefined && c.body !== null) { body = typeof c.body === "string" ? c.body : JSON.stringify(cloneData(c.body)); if (!Object.keys(headers).some(k => k.toLowerCase() === "content-type")) headers["content-type"] = typeof c.body === "string" ? "text/plain" : "application/json"; }
  const response = await safeHttps(string(c.url, "url"), { allowedHosts: (ctx.env.AUTOFLOW_HTTP_ALLOWED_HOSTS ?? "").split(","), method: string(c.method ?? "GET", "method").toUpperCase(), headers, body, assertOwned: ctx.assertOwned });
  if (response.status >= 400) throw new Error(`HTTP status ${response.status}`);
  return { output: { ...response, ok: response.status >= 200 && response.status < 300 } };
};
function telegram(method: string, params: string[], required: string[]): NodeHandler {
  return async (ctx, c) => {
    const id = string(c.credentialId, "credentialId"), cred = await ctx.getCredential(id, "telegram_bot");
    if (!cred || typeof cred.token !== "string" || !/^\d{5,20}:[A-Za-z0-9_-]{20,200}$/.test(cred.token)) throw new Error("Telegram credential is unavailable or invalid");
    const values: Record<string, unknown> = { ...c };
    values.chat_id ??= c.chatId; values.message_id ??= c.messageId; values.callback_query_id ??= c.callbackQueryId; values.parse_mode ??= c.parseMode;
    const body: Record<string, unknown> = Object.create(null);
    for (const p of params) if (values[p] !== undefined) body[p] = values[p];
    for (const p of required) if (body[p] === undefined || body[p] === null || body[p] === "") throw new Error(`Telegram ${p} is required`);
    if (body.text !== undefined) string(body.text, "Telegram text", 4096);
    if (body.parse_mode !== undefined && !["HTML", "Markdown", "MarkdownV2"].includes(String(body.parse_mode))) throw new Error("Invalid Telegram parse_mode");
    const response = await safeHttps(`https://api.telegram.org/bot${cred.token}/${method}`, { allowedHosts: ["api.telegram.org"], method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(cloneData(body)), assertOwned: ctx.assertOwned });
    const data = record(response.body, "Telegram response");
    if (response.status !== 200 || data.ok !== true) throw new Error(`Telegram ${method} failed (status ${response.status})`);
    return { output: data.result ?? null };
  };
}
const createContact: NodeHandler = async (ctx, c) => {
  const values = { workspaceId: ctx.workspaceId, firstName: string(c.firstName, "firstName", 256), lastName: c.lastName == null ? null : string(c.lastName, "lastName", 256), email: c.email == null ? null : string(c.email, "email", 512), phone: c.phone == null ? null : string(c.phone, "phone", 64), company: c.company == null ? null : string(c.company, "company", 256), telegramId: c.telegramId == null ? null : string(c.telegramId, "telegramId", 64), source: "workflow", lastInteractionAt: new Date() };
  await ctx.assertOwned(); const [row] = await ctx.db.insert(crmContacts).values(values).returning(); return { output: serializable(row) };
};
function serializable(row: unknown): unknown { return row === undefined ? null : cloneData(JSON.parse(JSON.stringify(row))); }
const findContact: NodeHandler = async (ctx, c) => {
  const query = string(c.query, "query", 256).replace(/[\\%_]/g, "\\$&"); await ctx.assertOwned();
  const [row] = await ctx.db.select().from(crmContacts).where(and(eq(crmContacts.workspaceId, ctx.workspaceId), or(ilike(crmContacts.firstName, `%${query}%`), ilike(crmContacts.email, `%${query}%`), ilike(crmContacts.phone, `%${query}%`)))).limit(1);
  return { output: serializable(row) };
};
async function checkStage(ctx: NodeCtx, pipelineId: string, stageId: string): Promise<void> {
  await ctx.assertOwned();
  const [stage] = await ctx.db.select({ id: crmStages.id }).from(crmStages).innerJoin(crmPipelines, eq(crmPipelines.id, crmStages.pipelineId))
    .where(and(eq(crmStages.id, stageId), eq(crmStages.pipelineId, pipelineId), eq(crmPipelines.workspaceId, ctx.workspaceId))).limit(1);
  if (!stage) throw new Error("Pipeline/stage is not available in this workspace");
}
const createDeal: NodeHandler = async (ctx, c) => {
  const pipelineId = string(c.pipelineId, "pipelineId", 64), stageId = string(c.stageId, "stageId", 64), contactId = c.contactId == null ? null : string(c.contactId, "contactId", 64);
  await checkStage(ctx, pipelineId, stageId);
  if (contactId) { const [contact] = await ctx.db.select({ id: crmContacts.id }).from(crmContacts).where(and(eq(crmContacts.id, contactId), eq(crmContacts.workspaceId, ctx.workspaceId))).limit(1); if (!contact) throw new Error("Contact is not available in this workspace"); }
  const valueMinor = finite(c.valueMinor ?? 0, "valueMinor"), currency = string(c.currency ?? "IRR", "currency", 3);
  if (!Number.isSafeInteger(valueMinor) || valueMinor < 0 || !/^[A-Z]{3}$/.test(currency)) throw new Error("Invalid deal amount/currency");
  await ctx.assertOwned(); const [row] = await ctx.db.insert(crmDeals).values({ workspaceId: ctx.workspaceId, pipelineId, stageId, contactId, title: string(c.title, "title", 256), valueMinor, currency }).returning(); return { output: serializable(row) };
};
const updateStage: NodeHandler = async (ctx, c) => {
  const id = string(c.dealId, "dealId", 64), stageId = string(c.stageId, "stageId", 64), status = string(c.status ?? "open", "status", 16);
  if (!["open", "won", "lost"].includes(status)) throw new Error("Invalid deal status");
  await ctx.assertOwned(); const [deal] = await ctx.db.select().from(crmDeals).where(and(eq(crmDeals.id, id), eq(crmDeals.workspaceId, ctx.workspaceId))).limit(1);
  if (!deal) throw new Error("Deal not found in this workspace"); await checkStage(ctx, deal.pipelineId, stageId);
  await ctx.assertOwned(); const [row] = await ctx.db.update(crmDeals).set({ stageId, status, closedAt: status === "open" ? null : new Date(), updatedAt: new Date() }).where(and(eq(crmDeals.id, id), eq(crmDeals.workspaceId, ctx.workspaceId), eq(crmDeals.pipelineId, deal.pipelineId))).returning();
  if (!row) throw new Error("Deal changed concurrently"); return { output: serializable(row) };
};
export function githubRepo(repo: unknown): string { const r = string(repo, "repo", 256); if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9_.-]{1,100}$/.test(r) || r.split("/").some(x => x === "." || x === "..")) throw new Error("Invalid GitHub owner/repository"); return r; }
export function githubPath(path: unknown): string {
  const p = string(path, "path", 1024); if (/[\\%?#\u0000-\u001f\u007f]/.test(p) || p.startsWith("/") || p.split("/").some(x => !x || x === "." || x === "..")) throw new Error("Invalid GitHub relative file path"); return p.split("/").map(encodeURIComponent).join("/");
}
async function github(ctx: NodeCtx, c: Record<string, unknown>, path: string, method = "GET", body?: unknown) {
  const cred = await ctx.getCredential(string(c.credentialId, "credentialId"), "github_pat");
  if (!cred || typeof cred.pat !== "string" || !/^[A-Za-z0-9_]{10,512}$/.test(cred.pat)) throw new Error("GitHub credential is unavailable or invalid");
  return safeHttps(`https://api.github.com${path}`, { allowedHosts: ["api.github.com"], method, headers: { authorization: `Bearer ${cred.pat}`, accept: "application/vnd.github+json", "content-type": "application/json", "user-agent": "autoflow-ir", "x-github-api-version": "2022-11-28" }, body: body === undefined ? undefined : JSON.stringify(body), assertOwned: ctx.assertOwned, maxBytes: 262144 });
}
function branch(c: Record<string, unknown>): string { const b = string(c.branch ?? "main", "branch", 256); if (/[\u0000-\u0020\\~^:?*\[\]]/.test(b) || b.includes("..") || b.includes("@{")) throw new Error("Invalid GitHub branch"); return b; }
const readFile: NodeHandler = async (ctx, c) => {
  const response = await github(ctx, c, `/repos/${githubRepo(c.repo)}/contents/${githubPath(c.path)}?ref=${encodeURIComponent(branch(c))}`);
  if (response.status !== 200) throw new Error(`GitHub status ${response.status}`); const data = record(response.body, "GitHub file");
  if (data.encoding !== "base64" || typeof data.content !== "string") throw new Error("GitHub response is not a base64 file");
  return { output: { content: Buffer.from(data.content.replace(/\s/g, ""), "base64").toString("utf8"), sha: data.sha } };
};
const writeFile: NodeHandler = async (ctx, c) => {
  const path = `/repos/${githubRepo(c.repo)}/contents/${githubPath(c.path)}`, ref = branch(c); let sha: string | undefined;
  if (c.overwrite !== false) { const current = await github(ctx, c, `${path}?ref=${encodeURIComponent(ref)}`); if (current.status === 200) sha = string(record(current.body, "GitHub file").sha, "sha", 64); else if (current.status !== 404) throw new Error(`GitHub status ${current.status}`); }
  const response = await github(ctx, c, path, "PUT", { message: string(c.message ?? "autoflow: update file", "message", 512), content: Buffer.from(typeof c.content === "string" ? c.content : "").toString("base64"), branch: ref, sha });
  if (response.status >= 300) throw new Error(`GitHub status ${response.status}`); return { output: response.body };
};
const createIssue: NodeHandler = async (ctx, c) => {
  if (c.labels !== undefined && (!Array.isArray(c.labels) || c.labels.length > 20 || c.labels.some(x => typeof x !== "string"))) throw new Error("Invalid issue labels");
  const response = await github(ctx, c, `/repos/${githubRepo(c.repo)}/issues`, "POST", { title: string(c.title, "title", 256), body: c.body === undefined ? "" : string(c.body, "body", 65536), labels: c.labels });
  if (response.status >= 300) throw new Error(`GitHub status ${response.status}`); return { output: response.body };
};
const unsupported: NodeHandler = async () => { throw new Error("Unsupported node: no side effect was performed; manual remapping is required"); };
const paymentSkeleton: NodeHandler = async () => { throw new Error("Payment skeleton only: provider integration is not implemented; no link/verification/payment was created"); };
const handlers: Record<string, NodeHandler> = {
  "trigger.manual": trigger, "trigger.webhook": trigger, "trigger.schedule": trigger, "trigger.telegram": trigger, "trigger.github": trigger,
  "logic.if": logicIf, "logic.switch": logicSwitch, "logic.filter": logicFilter, "logic.set": logicSet, "logic.merge": logicMerge,
  "action.delay": delay, "action.http": http,
  "action.telegram.sendMessage": telegram("sendMessage", ["chat_id", "text", "parse_mode", "reply_markup"], ["chat_id", "text"]),
  "action.telegram.sendPhoto": telegram("sendPhoto", ["chat_id", "photo", "caption", "parse_mode", "reply_markup"], ["chat_id", "photo"]),
  "action.telegram.editMessageText": telegram("editMessageText", ["chat_id", "message_id", "text", "parse_mode", "reply_markup"], ["chat_id", "message_id", "text"]),
  "action.telegram.deleteMessage": telegram("deleteMessage", ["chat_id", "message_id"], ["chat_id", "message_id"]),
  "action.telegram.answerCallbackQuery": telegram("answerCallbackQuery", ["callback_query_id", "text", "show_alert"], ["callback_query_id"]),
  "action.crm.createContact": createContact, "action.crm.findContact": findContact, "action.crm.createDeal": createDeal, "action.crm.updateDealStage": updateStage,
  "action.github.readFile": readFile, "action.github.writeFile": writeFile, "action.github.createIssue": createIssue,
  "action.payment.createLink": paymentSkeleton, "action.payment.verify": paymentSkeleton, "action.unsupported": unsupported,
};
export const REGISTRY: Readonly<Record<string, NodeHandler>> = Object.freeze(Object.assign(Object.create(null), Object.fromEntries(Object.entries(handlers).map(([type, handler]) => [type, async (ctx: NodeCtx, raw: Record<string, unknown>) => {
  await ctx.assertOwned();
  if (type === "action.unsupported" || type.startsWith("action.payment.")) return handler(ctx, {});
  const config = Object.fromEntries(Object.entries(raw).filter(([k]) => k !== "_raw" && k !== "_import"));
  return handler(ctx, resolveConfig(config, ctx.scope()));
}]))));
export const NODE_TYPES = Object.freeze(Object.keys(REGISTRY));
export const NODE_CATEGORIES: Record<string, readonly string[]> = Object.fromEntries(["trigger", "logic", "action.delay", "action.telegram", "action.crm", "action.github", "action.payment"].map(prefix => [prefix, NODE_TYPES.filter(t => t.startsWith(prefix))]));
export { buildScope };
