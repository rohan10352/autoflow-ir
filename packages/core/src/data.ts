// Bounded JSON-only data. Never invoke getters, inherited properties or coercion hooks.
export class DataError extends Error { override name = "DataError"; }
export const BLOCKED_KEYS = new Set(["__proto__", "prototype", "constructor"]);
export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}
export function assertKey(key: string): void {
  if (BLOCKED_KEYS.has(key)) throw new DataError(`Blocked object key: ${key}`);
}
export function cloneData(value: unknown, limits: { depth?: number; entries?: number; bytes?: number } = {}): unknown {
  let entries = 0, bytes = 0;
  const seen = new Set<object>();
  const walk = (v: unknown, depth: number): unknown => {
    if (++entries > (limits.entries ?? 20000) || depth > (limits.depth ?? 64)) throw new DataError("Data depth/entry budget exceeded");
    if (typeof v === "string") { bytes += v.length * 2; if (bytes > (limits.bytes ?? 1048576)) throw new DataError("Data size budget exceeded"); return v; }
    if (v === null || typeof v === "boolean" || v === undefined) return v;
    if (typeof v === "number" && Number.isFinite(v)) return v;
    if (typeof v !== "object" || v === null || (!Array.isArray(v) && !isRecord(v))) throw new DataError("Only finite JSON data is supported");
    if (seen.has(v)) throw new DataError("Cyclic data is not supported");
    seen.add(v);
    let out: unknown;
    if (Array.isArray(v)) {
      if (v.length > (limits.entries ?? 20000)) throw new DataError("Array size budget exceeded");
      const arr: unknown[] = [];
      for (let i = 0; i < v.length; i++) {
        const d = Object.getOwnPropertyDescriptor(v, String(i));
        if (!d || !("value" in d)) throw new DataError("Sparse arrays/accessors are not supported");
        arr.push(walk(d.value, depth + 1));
      }
      if (Object.keys(v).some(k => !/^(0|[1-9]\d*)$/.test(k))) throw new DataError("Array properties are not supported");
      out = arr;
    } else {
      const obj: Record<string, unknown> = Object.create(null);
      for (const key of Object.keys(v)) {
        assertKey(key); bytes += key.length * 2;
        if (bytes > (limits.bytes ?? 1048576)) throw new DataError("Data size budget exceeded");
        const d = Object.getOwnPropertyDescriptor(v, key)!;
        if (!("value" in d)) throw new DataError("Accessors are not supported");
        obj[key] = walk(d.value, depth + 1);
      }
      out = obj;
    }
    seen.delete(v); return out;
  };
  return walk(value, 0);
}
