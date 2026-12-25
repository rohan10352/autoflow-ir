import { cloneData, isRecord, BLOCKED_KEYS } from "./data.js";
import { validateExpression } from "./expressions.js";
export interface WFPosition { x: number; y: number }
export interface WFNode { key: string; type: string; name: string; position: WFPosition; config: Record<string, unknown> }
export interface WFEdge { id: string; source: string; target: string; sourcePort?: string; targetPort?: string }
export interface ImportSafety { safeToActivate: boolean; reasons: string[] }
export interface WorkflowDefinition {
  schema: "autoflow.workflow/v1"; name: string; version: number;
  settings: { timezone?: string; executionMode?: "sequential" | "parallel"; onError?: "stop" | "continue"; maxSteps?: number };
  nodes: WFNode[]; edges: WFEdge[];
  importMetadata?: { format: string; safety: ImportSafety; original: unknown };
}
export interface ImportResult { definition: WorkflowDefinition; warnings: string[]; unsupported: string[]; safety: ImportSafety }
export class ImportWarning extends Error { override name = "ImportWarning"; }
export function slugify(name: string): string { return name.toLowerCase().replace(/[^a-z0-9\u0600-\u06FF]+/g, "-").replace(/^-+|-+$/g, "") || "flow"; }
const identifier = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 128 && !BLOCKED_KEYS.has(v) && /^[\p{L}\p{N}_-]+$/u.test(v);
export function validateDefinition(input: unknown): { ok: true; value: WorkflowDefinition } | { ok: false; errors: string[] } {
  const errors: string[] = []; let d: unknown;
  try { d = cloneData(input); } catch (e) { return { ok: false, errors: [e instanceof Error ? e.message : "Invalid data"] }; }
  if (!isRecord(d)) return { ok: false, errors: ["Definition must be an object"] };
  if (d.schema !== "autoflow.workflow/v1") errors.push("Invalid schema");
  if (typeof d.name !== "string" || !d.name.trim() || d.name.length > 256) errors.push("Name is required (max 256)");
  if (!Number.isSafeInteger(d.version) || Number(d.version) < 1) errors.push("Version must be a positive integer");
  const settings = d.settings;
  if (!isRecord(settings)) errors.push("settings must be an object");
  else {
    if (settings.executionMode !== undefined && settings.executionMode !== "sequential") errors.push("Parallel execution is not supported");
    if (settings.onError !== undefined && !["stop", "continue"].includes(String(settings.onError))) errors.push("Invalid onError");
    if (settings.maxSteps !== undefined && (!Number.isInteger(settings.maxSteps) || Number(settings.maxSteps) < 1 || Number(settings.maxSteps) > 200)) errors.push("maxSteps must be 1..200");
    if (settings.timezone !== undefined) { try { if (typeof settings.timezone !== "string") throw Error(); new Intl.DateTimeFormat("en", { timeZone: settings.timezone }); } catch { errors.push("Invalid timezone"); } }
  }
  if (!Array.isArray(d.nodes) || d.nodes.length < 1 || d.nodes.length > 200) errors.push("nodes must have 1..200 entries");
  if (!Array.isArray(d.edges) || d.edges.length > 1000) errors.push("edges must have 0..1000 entries");
  if (!Array.isArray(d.nodes) || !Array.isArray(d.edges)) return { ok: false, errors };
  const nodes = new Map<string, WFNode>();
  for (const n of d.nodes) {
    if (!isRecord(n)) { errors.push("Invalid node"); continue; }
    if (!identifier(n.key) || nodes.has(n.key)) errors.push("Invalid/duplicate node key");
    else nodes.set(n.key, n as unknown as WFNode);
    if (typeof n.type !== "string" || n.type.length > 128) errors.push("Invalid node type");
    if (typeof n.name !== "string" || n.name.length > 256) errors.push("Invalid node name");
    if (!isRecord(n.position) || !Number.isFinite(n.position.x) || !Number.isFinite(n.position.y)) errors.push("Invalid node position");
    if (!isRecord(n.config)) errors.push("Invalid node config");
  }
  const ids = new Set<string>(), pairs = new Set<string>(), adjacency = new Map<string, string[]>();
  for (const e of d.edges) {
    if (!isRecord(e)) { errors.push("Invalid edge"); continue; }
    if (!identifier(e.id) || ids.has(e.id)) errors.push("Invalid/duplicate edge id"); else ids.add(e.id);
    if (typeof e.source !== "string" || typeof e.target !== "string" || !nodes.has(e.source) || !nodes.has(e.target)) { errors.push("Unknown edge endpoint"); continue; }
    const source = nodes.get(e.source)!; const port = e.sourcePort ?? "main";
    const allowed = source.type === "logic.if" ? ["true", "false"] : source.type === "logic.filter" ? ["pass"] : source.type === "logic.switch" ? Array.from({ length: Array.isArray(source.config?.cases) ? source.config.cases.length + 1 : 1 }, (_, i) => `out${i}`) : ["main"];
    if (typeof port !== "string" || !allowed.includes(port)) errors.push(`Invalid source port on ${e.id}`);
    if (e.targetPort !== undefined && e.targetPort !== "main") errors.push("Multiple input port semantics are not supported");
    if (nodes.get(e.target)?.type.startsWith("trigger.")) errors.push("Triggers cannot have incoming edges");
    const pair = `${e.source}:${port}:${e.target}`; if (pairs.has(pair)) errors.push("Duplicate connection"); pairs.add(pair);
    adjacency.set(e.source, [...(adjacency.get(e.source) ?? []), e.target]);
  }
  const active = new Set<string>(), done = new Set<string>();
  const visit = (key: string): boolean => { if (active.has(key)) return false; if (done.has(key)) return true; active.add(key); for (const next of adjacency.get(key) ?? []) if (!visit(next)) return false; active.delete(key); done.add(key); return true; };
  if ([...nodes.keys()].some(k => !visit(k))) errors.push("Loops are not supported");
  if (errors.length) return { ok: false, errors };
  return { ok: true, value: d as unknown as WorkflowDefinition };
}
/** Activation must call this as well as structural validation. Unsupported imports are drafts only. */
export function getActivationIssues(input: unknown): string[] {
  const valid = validateDefinition(input); if (!valid.ok) return valid.errors;
  const d = valid.value, issues: string[] = [];
  if (d.importMetadata && (!isRecord(d.importMetadata.safety) || d.importMetadata.safety.safeToActivate !== true)) issues.push("Imported workflow requires manual review/remapping");
  for (const n of d.nodes) {
    if (n.type === "action.unsupported") issues.push(`Unsupported node ${n.key}`);
    if (n.type.startsWith("action.payment.")) issues.push(`Payment integration is only a non-executable skeleton (${n.key})`);
    if (n.type === "trigger.schedule" && (typeof n.config.cron !== "string" || !n.config.cron.trim())) issues.push(`Explicit schedule required for ${n.key}`);
    if (isRecord(n.config._import) && n.config._import.requiresReview === true) issues.push(`Import remapping required for ${n.key}`);
    const scan = (v: unknown): void => {
      if (typeof v === "string" && (v.includes("{{") || v.startsWith("="))) {
        try { const matches = [...v.matchAll(/\{\{([\s\S]*?)\}\}/g)]; if (!matches.length) throw Error(); for (const m of matches) validateExpression(m[1]); }
        catch { issues.push(`Unsupported expression in ${n.key}`); }
      } else if (Array.isArray(v)) v.forEach(scan); else if (isRecord(v)) for (const [k, x] of Object.entries(v)) if (k !== "_raw" && k !== "_import") scan(x);
    }; scan(n.config);
  }
  return [...new Set(issues)];
}
