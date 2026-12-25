import { ApiError, assert } from "../util/validation.js";
export type GithubRequest = (token: string, path: string, init?: RequestInit) => Promise<{ status: number; json: unknown }>;
export const githubRequest: GithubRequest = async (token, path, init = {}) => {
  assert(token && path.startsWith("/repos/"), "github_configuration_error", 502);
  const response = await fetch(`https://api.github.com${path}`, { ...init, redirect: "error", signal: AbortSignal.timeout(10_000),
    headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "content-type": "application/json", "user-agent": "autoflow-ir", "x-github-api-version": "2022-11-28" } });
  const text = await response.text();
  assert(text.length <= 1024 * 1024, "github_response_too_large", 502);
  try { return { status: response.status, json: text ? JSON.parse(text) : null }; } catch { throw new ApiError(502, "github_invalid_response"); }
};
interface Location { token: string; repo: string; branch: string; path: string }
const filePath = (a: Location) => `/repos/${a.repo.split("/").map(encodeURIComponent).join("/")}/contents/${a.path.split("/").map(encodeURIComponent).join("/")}`;
export async function getFile(gh: GithubRequest, args: Location): Promise<{ content: string; sha: string } | null> {
  const result = await gh(args.token, `${filePath(args)}?ref=${encodeURIComponent(args.branch)}`);
  if (result.status === 404) return null;
  assert(result.status === 200, "github_read_failed", 502);
  const data = result.json as { content?: string; encoding?: string; sha?: string; size?: number };
  assert(data.encoding === "base64" && typeof data.content === "string" && typeof data.sha === "string" && (data.size ?? Infinity) <= 256 * 1024, "github_invalid_file", 502);
  return { content: data.content, sha: data.sha };
}
export async function putFile(gh: GithubRequest, args: Location & { content: string; message: string; expectedSha: string | null }): Promise<{ sha: string }> {
  const result = await gh(args.token, filePath(args), { method: "PUT", body: JSON.stringify({ message: args.message, content: args.content,
    branch: args.branch, ...(args.expectedSha ? { sha: args.expectedSha } : {}) }) });
  if ([409, 422].includes(result.status)) throw new ApiError(409, "sync_conflict");
  assert(result.status === 200 || result.status === 201, "github_write_failed", 502);
  const sha = (result.json as { content?: { sha?: string } }).content?.sha;
  assert(typeof sha === "string" && /^[0-9a-f]{40,64}$/.test(sha), "github_invalid_response", 502);
  return { sha };
}
