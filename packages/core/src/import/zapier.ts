import type { ImportResult, WFNode, WFEdge } from "../types.js";
import { sourceObject, list, record, string, originalConfig, finish } from "./shared.js";
// No official universal Zapier export exists. This is a review-only backup adapter.
export function importZapier(json: unknown): ImportResult {
  const src = sourceObject(json), reasons = ["Zapier backup dialect is not authoritative; review every mapping before activation"];
  let zap = src;
  if (src.zaps !== undefined) {
    const zaps = list(src.zaps, "zaps"); zap = zaps[0];
    if (zaps.length > 1) reasons.push("Only the first Zap is represented; all Zaps are preserved in importMetadata.original");
  }
  const steps = list(zap.steps, "steps"), nodes: WFNode[] = [], edges: WFEdge[] = [], ids = new Map<string, string>();
  steps.forEach((step, index) => { const id = step.id === undefined ? String(index + 1) : String(step.id); if (ids.has(id)) throw new Error("Duplicate Zap step id"); ids.set(id, `n${index + 1}`); });
  steps.forEach((step, index) => {
    const key = `n${index + 1}`, app = string(step.app).toLowerCase(), action = string(step.action).toLowerCase(), params = record(step.params);
    let type = "action.unsupported", config: Record<string, unknown> = {};
    if (app === "webhook" && action === "catch_hook") { type = "trigger.webhook"; config = { method: "POST" }; }
    if (["schedule", "schedule-by-zapier"].includes(app)) { type = "trigger.schedule"; if (typeof params.cron === "string") config = { cron: params.cron }; }
    if (app === "telegram" && ["send_message", "send_photo"].includes(action)) { type = action === "send_photo" ? "action.telegram.sendPhoto" : "action.telegram.sendMessage"; config = { chat_id: params.chatId ?? params.to, text: params.text ?? params.message, photo: params.photo ?? params.file }; }
    if (app === "webhooks-by-zapier" && ["get", "post", "put", "delete", "custom_request"].includes(action)) { type = "action.http"; config = { url: params.url, method: action === "custom_request" ? params.method : action.toUpperCase(), headers: params.headers, body: params.body }; }
    nodes.push({ key, type, name: `${app || "unknown"}/${action || "unknown"}`, position: { x: index * 220, y: 0 }, config: originalConfig(step, config, true) });
    if (index > 0 && step.connections === undefined && step.parent === undefined) edges.push({ id: `e${edges.length + 1}`, source: `n${index}`, target: key, sourcePort: "main" });
    if (step.parent !== undefined) { const parent = ids.get(String(step.parent)); if (parent) edges.push({ id: `e${edges.length + 1}`, source: parent, target: key, sourcePort: "main" }); else reasons.push(`Unresolved Zap parent on ${key}`); }
    if (step.connections !== undefined || step.branches !== undefined || step.paths !== undefined || step.filter !== undefined) reasons.push(`Connections/branches/filter on ${key} require explicit reconstruction; original data is preserved`);
  });
  return finish("zapier", src, nodes, edges, [], reasons);
}
