import { z } from "zod";

const origin = z.string().url().refine((s) => {
  const u = new URL(s);
  return u.origin === s && (u.protocol === "https:" || (u.protocol === "http:" && ["localhost", "127.0.0.1"].includes(u.hostname)));
}, "WEB_ORIGIN must be an HTTPS origin (HTTP loopback is allowed for development)");

/** Public, operator-configured egress allowlist for action.http. Empty/absent = no hosts allowed. */
const httpAllowlist = z.string().max(4096).optional().transform((v) => (v ?? "").trim())
  .refine((v) => v === "" || v.split(",").every((h) => /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+(:\d{1,5})?$/i.test(h.trim())),
    "AUTOFLOW_HTTP_ALLOWED_HOSTS must be comma-separated hostnames");

const schema = z.object({
  DATABASE_URL: z.string().url().refine((s) => /^postgres(?:ql)?:\/\//.test(s)),
  JWT_SECRET: z.string().min(32),
  ENCRYPTION_KEY: z.string().refine((s) => {
    try { return /^[A-Za-z0-9+/]{43}=$/.test(s) && atob(s).length === 32; } catch { return false; }
  }, "ENCRYPTION_KEY must be base64 encoding of exactly 32 bytes"),
  WEB_ORIGIN: origin,
  GITHUB_WEBHOOK_SECRET: z.string().min(32),
  AUTOFLOW_HTTP_ALLOWED_HOSTS: httpAllowlist,
  BOOTSTRAP_ENABLED: z.enum(["true", "false"]).default("false"),
  BOOTSTRAP_TOKEN: z.string().min(32).optional(),
}).superRefine((e, ctx) => {
  if (e.BOOTSTRAP_ENABLED === "true" && !e.BOOTSTRAP_TOKEN) ctx.addIssue({ code: "custom", path: ["BOOTSTRAP_TOKEN"], message: "required when bootstrap is enabled" });
});
export type Env = z.infer<typeof schema>;
export function parseEnv(input: unknown): Env {
  const result = schema.safeParse(input);
  // Never include rejected values (connection strings or keys) in diagnostics.
  if (!result.success) throw new Error(`Invalid API configuration: ${[...new Set(result.error.issues.map((i) => i.path.join(".")))].join(", ")}`);
  return result.data;
}
/** Only public, non-secret values may reach workflow expressions / the engine. */
export const EXPR_ENV_KEYS = ["WEB_ORIGIN", "AUTOFLOW_HTTP_ALLOWED_HOSTS"] as const;
export function exprEnv(env: Env): Record<string, string> {
  return Object.fromEntries(EXPR_ENV_KEYS.map((k) => [k, env[k] ?? ""]));
}
