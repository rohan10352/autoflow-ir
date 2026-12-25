// Node HTTPS transport with DNS pinning. No ambient fetch, proxies or redirects.
// A runtime without node:https/dns support must fail closed, not substitute unchecked fetch.
import { lookup } from "node:dns/promises";
import { request } from "node:https";
import { isIP } from "node:net";
import ipaddr from "ipaddr.js";
export interface SafeHttpOptions {
  allowedHosts: string[]; method?: string; headers?: Record<string, string>; body?: string;
  timeoutMs?: number; maxBytes?: number; assertOwned(): Promise<void>;
}
export function publicAddress(address: string): boolean {
  try {
    let parsed = ipaddr.parse(address);
    if (parsed.kind() === "ipv6" && (parsed as ipaddr.IPv6).isIPv4MappedAddress()) parsed = (parsed as ipaddr.IPv6).toIPv4Address();
    return parsed.range() === "unicast";
  } catch { return false; }
}
export function validateHttpsUrl(raw: string, hosts: string[]): URL {
  if (raw.length > 8192 || /[\u0000-\u0020\\]/.test(raw)) throw new Error("Invalid HTTPS URL");
  const url = new URL(raw), host = url.hostname.toLowerCase();
  if (url.protocol !== "https:" || url.username || url.password || url.hash || (url.port && url.port !== "443")) throw new Error("Only credential-free HTTPS on port 443 is allowed");
  if (!host.includes(".") || host.endsWith(".") || isIP(host.replace(/^\[|\]$/g, "")) || !/^[a-z0-9.-]+$/.test(host) || /(^|\.)(localhost|local|internal|lan|home|test|invalid|onion)$/.test(host) || host === "metadata.google.internal") throw new Error("Internal/IP destinations are forbidden");
  const allowed = hosts.map(h => h.trim().toLowerCase()).filter(Boolean);
  if (!allowed.includes(host)) throw new Error("Destination is not in AUTOFLOW_HTTP_ALLOWED_HOSTS (exact hostname allowlist)");
  return url;
}
export async function safeHttps(raw: string, options: SafeHttpOptions): Promise<{ status: number; headers: Record<string, string>; body: unknown }> {
  const url = validateHttpsUrl(raw, options.allowedHosts), timeoutMs = Math.min(Math.max(options.timeoutMs ?? 10000, 1), 15000), maxBytes = Math.min(Math.max(options.maxBytes ?? 65536, 1), 262144);
  const method = options.method ?? "GET";
  if (!["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"].includes(method)) throw new Error("Unsupported HTTP method");
  if (Buffer.byteLength(options.body ?? "") > 262144) throw new Error("HTTP request body exceeds cap");
  const headers: Record<string, string> = Object.create(null);
  for (const [name, value] of Object.entries(options.headers ?? {})) {
    const key = name.toLowerCase();
    if (!/^[a-z0-9!#$%&'*+.^_`|~-]+$/.test(key) || /[\r\n\u0000]/.test(value) || value.length > 8192 || ["host", "connection", "content-length", "transfer-encoding", "upgrade", "proxy-authorization", "proxy-connection", "forwarded", "x-forwarded-host"].includes(key)) throw new Error("Forbidden/invalid HTTP header");
    headers[key] = value;
  }
  if (Object.keys(headers).length > 64) throw new Error("Too many HTTP headers");
  headers["accept-encoding"] = "identity";
  const controller = new AbortController(), timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const records = await Promise.race([
      lookup(url.hostname, { all: true, verbatim: true }),
      new Promise<never>((_, reject) => controller.signal.addEventListener("abort", () => reject(new Error("HTTP/DNS deadline exceeded")), { once: true })),
    ]);
    if (!records.length || records.some(r => !publicAddress(r.address))) throw new Error("DNS resolved to a private/reserved address");
    if (controller.signal.aborted) throw new Error("HTTP deadline exceeded");
    const pinned = records[0];
    await options.assertOwned();
    return await new Promise((resolve, reject) => {
      const req = request(url, {
        method, headers, agent: false, signal: controller.signal, servername: url.hostname,
        lookup: (_hostname, _options, callback) => callback(null, pinned.address, pinned.family),
      }, res => {
        if ((res.statusCode ?? 0) >= 300 && (res.statusCode ?? 0) < 400) { res.destroy(); reject(new Error("HTTP redirects are forbidden")); return; }
        const encoding = res.headers["content-encoding"];
        if (encoding && encoding !== "identity") { res.destroy(); reject(new Error("Compressed HTTP responses are unsupported")); return; }
        if (Number(res.headers["content-length"]) > maxBytes) { res.destroy(); reject(new Error("HTTP response exceeds cap")); return; }
        const chunks: Buffer[] = []; let bytes = 0;
        res.on("data", (chunk: Buffer) => { bytes += chunk.length; if (bytes > maxBytes) { res.destroy(new Error("HTTP response exceeds cap")); return; } chunks.push(chunk); });
        res.on("error", reject); res.on("aborted", () => reject(new Error("HTTP response aborted")));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8"); let body: unknown = text;
          if ((res.headers["content-type"] ?? "").toLowerCase().includes("json") && text) { try { body = JSON.parse(text); } catch { reject(new Error("Invalid JSON response")); return; } }
          const responseHeaders: Record<string, string> = Object.create(null);
          for (const key of ["content-type", "content-length", "etag", "last-modified", "retry-after"]) if (typeof res.headers[key] === "string") responseHeaders[key] = res.headers[key];
          resolve({ status: res.statusCode ?? 0, headers: responseHeaders, body });
        });
      });
      req.on("error", () => reject(new Error("HTTPS transport failed or timed out"))); // Never leak token-bearing URLs.
      if (options.body !== undefined && method !== "GET" && method !== "HEAD") req.write(options.body);
      req.end();
    });
  } finally { clearTimeout(timer); }
}
