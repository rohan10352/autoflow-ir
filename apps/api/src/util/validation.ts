import { z } from "zod";
export const uuid = z.string().uuid();
export const idParams = z.object({ id: uuid }).strict();
export const name = z.string().trim().min(1).max(160);
export const jsonObject = z.record(z.unknown());
export const emptyBody = z.object({}).strict();
export class ApiError extends Error {
  constructor(public statusCode: number, public code: string) { super(code); }
}
export function assert(condition: unknown, code = "not_found", status = 404): asserts condition {
  if (!condition) throw new ApiError(status, code);
}
export function rows<T extends Record<string, unknown>>(result: unknown): T[] {
  if (!Array.isArray(result)) throw new Error("Unexpected database driver result");
  return result as T[];
}
