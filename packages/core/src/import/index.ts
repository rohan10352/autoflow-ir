import type { ImportResult } from "../types.js";
import { sourceObject } from "./shared.js";
import { importN8n } from "./n8n.js";
import { importMake } from "./make.js";
import { importZapier } from "./zapier.js";
export type ImportFormat = "n8n" | "make" | "zapier" | "auto";
export function importWorkflow(json: unknown, format: ImportFormat = "auto"): ImportResult & { format: ImportFormat } {
  const src = sourceObject(json);
  const matches = [Array.isArray(src.nodes) ? "n8n" : "", Array.isArray(src.flow) ? "make" : "", Array.isArray(src.steps) || Array.isArray(src.zaps) ? "zapier" : ""].filter(Boolean);
  if (format === "auto" && matches.length !== 1) throw new Error("Unrecognized or ambiguous workflow export; specify its format");
  const fmt = format === "auto" ? matches[0] : format;
  if (!["n8n", "make", "zapier"].includes(fmt)) throw new Error("Unsupported import format");
  const result = fmt === "n8n" ? importN8n(src) : fmt === "make" ? importMake(src) : importZapier(src);
  return { ...result, format: fmt as ImportFormat };
}
export { importN8n, importMake, importZapier };
