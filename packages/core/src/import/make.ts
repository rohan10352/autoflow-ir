import type { ImportResult, WFEdge, WFNode } from "../types.js";
import { sourceObject, list, record, string, originalConfig, finish } from "./shared.js";
// Make expressions, router filters, connections and credentials require explicit remapping.
export function importMake(json: unknown): ImportResult {
  const src = sourceObject(json), modules = list(src.flow, "flow"), nodes: WFNode[] = [], edges: WFEdge[] = [], reasons: string[] = [];
  const ids = new Map<string, string>(), explicit: Array<{ source: string; target: string }> = [];
  function walk(flow: Record<string, unknown>[], parent?: string, branch?: number, depth = 0): void {
    if (depth > 16) throw new Error("Make route nesting limit exceeded");
    let previous = parent;
    for (const m of flow) {
      if (nodes.length >= 200) throw new Error("Make module limit exceeded");
      const key = `n${nodes.length + 1}`, id = m.id === undefined ? key : String(m.id);
      if (ids.has(id)) throw new Error("Duplicate Make module id"); ids.set(id, key);
      const name = string(m.module, "unknown"), cfg = { ...record(m.parameters), ...record(m.mapper) };
      const map: Record<string, string> = Object.assign(Object.create(null), { "telegram:WatchUpdates": "trigger.telegram", "webhook:CustomWebHook": "trigger.webhook", "http:ActionSendData": "action.http", "telegram:ActionSendMessage": "action.telegram.sendMessage", "telegram:ActionSendPhoto": "action.telegram.sendPhoto", "telegram:ActionDeleteMessage": "action.telegram.deleteMessage", "builtin:Sleep": "action.delay" });
      const type = map[name] ?? "action.unsupported";
      const designer = record(record(m.metadata).designer);
      const config = type === "action.http" ? { url: cfg.url, method: cfg.method, body: cfg.body, headers: cfg.headers } : type === "action.delay" ? { seconds: cfg.duration } : type.startsWith("action.telegram.") ? { chat_id: cfg.chatId ?? cfg.chat_id, text: cfg.text, photo: cfg.photo, message_id: cfg.messageId, caption: cfg.caption } : {};
      nodes.push({ key, type, name, position: { x: typeof designer.x === "number" ? designer.x : 0, y: typeof designer.y === "number" ? designer.y : 0 }, config: originalConfig(m, config, true) });
      if (previous) edges.push({ id: `e${edges.length + 1}`, source: previous, target: key, sourcePort: branch === undefined ? "main" : `route${branch}` });
      branch = undefined; previous = key;
      if (m.filter) reasons.push(`Make filter on ${key} is preserved but not executable`);
      if (designer.connections !== undefined) {
        if (!Array.isArray(designer.connections)) throw new Error("Invalid Make connections");
        for (const c of designer.connections) explicit.push({ source: key, target: String(record(c).id) });
      }
      if (m.routes !== undefined) {
        if (!Array.isArray(m.routes)) throw new Error("Invalid Make routes");
        reasons.push(`Router ${key} requires manual branch reconstruction`);
        m.routes.forEach((route, i) => { const f = record(route).flow; if (f !== undefined && (!Array.isArray(f) || f.some(x => !record(x) || x === null))) throw new Error("Invalid Make route flow"); if (Array.isArray(f) && f.length) walk(list(f, "route.flow"), key, i, depth + 1); });
      }
    }
  }
  walk(modules);
  for (const e of explicit) {
    const target = ids.get(e.target); if (!target) reasons.push(`Unresolved Make connection ${e.target}`);
    else if (!edges.some(x => x.source === e.source && x.target === target)) edges.push({ id: `e${edges.length + 1}`, source: e.source, target, sourcePort: "main" });
  }
  return finish("make", src, nodes, edges, [], reasons);
}
