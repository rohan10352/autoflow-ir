// Loss-aware subset importer. Raw nodes and the complete export remain available for review.
import type { WFEdge, WFNode, ImportResult } from "../types.js";
import { finish, sourceObject, list, record, string, position, originalConfig, hasCredentials } from "./shared.js";
const typeMap: Record<string, string> = Object.assign(Object.create(null), {
  "n8n-nodes-base.manualTrigger": "trigger.manual", "n8n-nodes-base.webhook": "trigger.webhook",
  "n8n-nodes-base.telegramTrigger": "trigger.telegram", "n8n-nodes-base.scheduleTrigger": "trigger.schedule",
  "n8n-nodes-base.if": "logic.if", "n8n-nodes-base.filter": "logic.filter", "n8n-nodes-base.set": "logic.set",
  "n8n-nodes-base.noOp": "logic.set", "n8n-nodes-base.httpRequest": "action.http",
});
const telegramOps: Record<string, string> = Object.assign(Object.create(null), {
  "message:sendMessage": "sendMessage", "message:sendPhoto": "sendPhoto", "message:editMessageText": "editMessageText",
  "message:deleteMessage": "deleteMessage", "callback_query:answerQuery": "answerCallbackQuery",
});
function translate(n: Record<string, unknown>): { type: string; config: Record<string, unknown>; review: boolean } {
  const p = record(n.parameters), originalType = string(n.type);
  let type = typeMap[originalType] ?? "action.unsupported", config: Record<string, unknown> = {}, review = hasCredentials(n);
  if (originalType === "n8n-nodes-base.telegram") {
    const operation = telegramOps[`${p.resource ?? "message"}:${p.operation ?? "sendMessage"}`];
    if (operation) { type = `action.telegram.${operation}`; config = { chat_id: p.chatId, text: p.text, photo: p.photo, caption: p.caption, message_id: p.messageId, callback_query_id: p.callbackQueryId, parse_mode: p.parse_mode ?? p.parseMode, reply_markup: p.replyMarkup }; }
    review = true; // Foreign credential IDs cannot authorize local credentials.
  } else if (type === "trigger.manual") review ||= Object.keys(p).length !== 0;
  else if (type === "trigger.webhook") { config = { method: p.httpMethod ?? "GET", path: p.path }; review = true; }
  else if (type === "trigger.telegram") { config = { updates: p.updates }; review = true; }
  else if (type === "trigger.schedule") {
    const intervals = record(p.rule).interval;
    const interval = Array.isArray(intervals) && intervals.length === 1 ? record(intervals[0]) : {};
    const cron = p.cronExpression ?? record(p.rule).cronExpression ?? interval.expression;
    config = typeof cron === "string" ? { cron } : {};
    review = true; // No arbitrary fallback interval/timezone.
  } else if (type === "logic.if" || type === "logic.filter") {
    const conditions = record(p.conditions), rows = conditions.conditions;
    const condition = Array.isArray(rows) && rows.length === 1 ? record(rows[0]) : {};
    const operator = record(condition.operator);
    const operations: Record<string, string> = Object.assign(Object.create(null), { equals: "equals", notEquals: "notEquals", empty: "isEmpty", notEmpty: "isNotEmpty", contains: "contains", startsWith: "startsWith", endsWith: "endsWith", gt: "gt", gte: "gte", lt: "lt", lte: "lte" });
    const op = operations[string(operator.operation)];
    if (!op || record(conditions.options).typeValidation === "loose" || conditions.combinator === "or") { type = "action.unsupported"; review = true; }
    else { config = { left: condition.leftValue, right: condition.rightValue, op }; review = true; }
  } else if (type === "logic.set") {
    const assignments = record(p.assignments).assignments;
    if (originalType.endsWith("noOp")) config = { values: {} };
    else if (Array.isArray(assignments)) {
      const values: Record<string, unknown> = Object.create(null);
      for (const a of assignments) { const row = record(a); if (typeof row.name !== "string" || row.name.includes(".") || Object.hasOwn(values, row.name)) { review = true; continue; } values[row.name] = row.value; }
      config = { values, keepInput: p.includeOtherFields === true }; review = true;
    } else { type = "action.unsupported"; review = true; }
  } else if (type === "action.http") {
    config = { url: p.url, method: p.method ?? "GET", headers: p.headers, body: p.body ?? p.jsonBody }; review = true;
  }
  if (type === "action.unsupported") review = true;
  return { type, config, review };
}
export function importN8n(json: unknown): ImportResult {
  const src = sourceObject(json), raw = list(src.nodes, "nodes"), warnings: string[] = [], reasons: string[] = [];
  const keys = new Map<string, string>();
  const nodes: WFNode[] = raw.map((n, index) => {
    const name = string(n.name); if (!name || keys.has(name)) throw new Error("n8n node names must be unique/nonempty");
    const key = `n${index + 1}`; keys.set(name, key); const mapped = translate(n);
    return { key, type: mapped.type, name, position: position(n.position, index), config: originalConfig(n, mapped.config, mapped.review) };
  });
  const edges: WFEdge[] = [];
  if (src.connections !== undefined && (src.connections === null || typeof src.connections !== "object" || Array.isArray(src.connections))) throw new Error("Invalid n8n connections");
  for (const [name, rawConnections] of Object.entries(record(src.connections))) {
    const source = keys.get(name); if (!source) { reasons.push(`Unresolved source ${name}; preserved in original export`); continue; }
    const type = nodes.find(n => n.key === source)!.type;
    for (const [channel, ports] of Object.entries(record(rawConnections))) {
      if (channel !== "main" || !Array.isArray(ports)) { reasons.push(`Unsupported connection channel ${name}/${channel}`); continue; }
      ports.forEach((outputs, index) => {
        if (!Array.isArray(outputs)) { reasons.push(`Malformed connection port ${name}/${index}`); return; }
        const port = type === "logic.if" ? index === 0 ? "true" : index === 1 ? "false" : `unsupported${index}` : type === "logic.filter" ? index === 0 ? "pass" : `unsupported${index}` : index === 0 ? "main" : `unsupported${index}`;
        for (const output of outputs) {
          const target = record(output), targetKey = keys.get(string(target.node));
          if (!targetKey) { reasons.push(`Unresolved connection from ${name}; preserved in original export`); continue; }
          edges.push({ id: `e${edges.length + 1}`, source, target: targetKey, sourcePort: port, targetPort: target.index === undefined || target.index === 0 ? "main" : `input${target.index}` });
          if (target.type !== undefined && target.type !== "main") reasons.push("Non-main target channel requires review");
        }
      });
    }
  }
  if (src.pinData || src.staticData || src.settings) warnings.push("Source execution settings/pinned data are preserved, not executed");
  return finish("n8n", src, nodes, edges, warnings, reasons);
}
export { slugify } from "../types.js";
