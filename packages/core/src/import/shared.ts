import { cloneData, isRecord } from "../data.js";
import { getActivationIssues, type ImportResult, type WFNode, type WFEdge, type WorkflowDefinition } from "../types.js";
export function sourceObject(value: unknown): Record<string, unknown> { const v = cloneData(value); if (!isRecord(v)) throw new Error("Import must be a JSON object"); return v; }
export function list(value: unknown, name: string): Record<string, unknown>[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 200 || value.some(x => !isRecord(x))) throw new Error(`${name} must contain 1..200 objects`);
  return value as Record<string, unknown>[];
}
export function record(v: unknown): Record<string, unknown> { return isRecord(v) ? v : {}; }
export function string(v: unknown, fallback = ""): string { return typeof v === "string" ? v : fallback; }
export function position(v: unknown, index: number): { x: number; y: number } {
  const a = Array.isArray(v) ? v : []; return { x: typeof a[0] === "number" ? a[0] : index * 220, y: typeof a[1] === "number" ? a[1] : 0 };
}
export function originalConfig(original: Record<string, unknown>, config: Record<string, unknown>, review: boolean): Record<string, unknown> {
  return { ...config, _raw: original, _import: { requiresReview: review } };
}
export function finish(format: string, original: unknown, nodes: WFNode[], edges: WFEdge[], warnings: string[], reasons: string[] = []): ImportResult {
  const definition: WorkflowDefinition = { schema: "autoflow.workflow/v1", name: string(record(original).name ?? record(original).title, `Imported ${format} workflow`), version: 1, settings: { executionMode: "sequential", onError: "stop" }, nodes, edges };
  const unsupported = nodes.filter(n => n.type === "action.unsupported").map(n => n.key);
  reasons.push(...getActivationIssues(definition));
  if (nodes.filter(n => n.type.startsWith("trigger.")).length !== 1) reasons.push("Exactly one mapped trigger must be reviewed/selected");
  const safety = { safeToActivate: reasons.length === 0, reasons: [...new Set(reasons)] };
  warnings.push(...safety.reasons); definition.importMetadata = { format, original, safety };
  return { definition, warnings: [...new Set(warnings)], unsupported, safety };
}
export function hasCredentials(v: Record<string, unknown>): boolean {
  return ["credentials", "authentication", "connection", "connectionId", "__IMTCONN__"].some(k => v[k] != null) || Object.keys(record(v.parameters)).some(k => /conn|auth|token|credential/i.test(k));
}
