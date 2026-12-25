// Deliberately small, bounded expression language; no JavaScript execution.
import { assertKey, cloneData, isRecord } from "./data.js";
export class ExprError extends Error { override name = "ExprError"; }
type Token = { kind: "string" | "number" | "id" | "op"; value: string };
type Ast = { kind: "literal"; value: unknown } | { kind: "id"; name: string } |
  { kind: "member"; object: Ast; key: Ast; optional: boolean } |
  { kind: "call"; callee: Ast; args: Ast[] } | { kind: "unary"; op: string; value: Ast } |
  { kind: "binary"; op: string; left: Ast; right: Ast } | { kind: "conditional"; test: Ast; yes: Ast; no: Ast } |
  { kind: "array"; values: Ast[] } | { kind: "object"; entries: [string, Ast][] };
const own = (o: object, k: string) => Object.hasOwn(o, k);
const precedence: Record<string, number> = Object.assign(Object.create(null), {
  "??": 1, "||": 2, "&&": 3, "==": 4, "!=": 4, "===": 4, "!==": 4,
  "<": 5, ">": 5, "<=": 5, ">=": 5, "+": 6, "-": 6, "*": 7, "/": 7, "%": 7,
});
const roots = new Set(["$json", "$node", "$env", "$vars", "$now"]);
function scalar(v: unknown): string | number | boolean | null | undefined {
  if (v !== null && typeof v === "object") throw new ExprError("Object coercion is not supported");
  if (typeof v === "function" || typeof v === "symbol" || typeof v === "bigint") throw new ExprError("Non-JSON scalar");
  return v as string | number | boolean | null | undefined;
}
const text = (v: unknown) => String(scalar(v));
const num = (v: unknown) => { const n = Number(scalar(v)); if (!Number.isFinite(n)) throw new ExprError("Expected a finite number"); return n; };
type Fn = (args: unknown[]) => unknown;
const functions: Record<string, Fn> = Object.assign(Object.create(null), {
  number: (a: unknown[]) => num(a[0]), string: (a: unknown[]) => text(a[0]), boolean: (a: unknown[]) => Boolean(a[0]),
  parseInt: (a: unknown[]) => { const radix = a[1] === undefined ? 10 : num(a[1]); if (radix < 2 || radix > 36 || !Number.isInteger(radix)) throw new ExprError("Invalid radix"); return Number.parseInt(text(a[0]), radix); },
  parseFloat: (a: unknown[]) => Number.parseFloat(text(a[0])),
  keys: (a: unknown[]) => { if (!isRecord(a[0]) && !Array.isArray(a[0])) throw new ExprError("keys expects JSON object/array"); return Object.keys(a[0]); },
  values: (a: unknown[]) => { if (!isRecord(a[0]) && !Array.isArray(a[0])) throw new ExprError("values expects JSON object/array"); return Object.values(a[0]); },
  length: (a: unknown[]) => { if (typeof a[0] !== "string" && !Array.isArray(a[0])) throw new ExprError("length expects string/array"); return a[0].length; },
  isEmpty: (a: unknown[]) => a[0] == null || a[0] === "" || ((Array.isArray(a[0]) || isRecord(a[0])) && Object.keys(a[0]).length === 0),
  upper: (a: unknown[]) => text(a[0]).toUpperCase(), lower: (a: unknown[]) => text(a[0]).toLowerCase(), trim: (a: unknown[]) => text(a[0]).trim(),
  round: (a: unknown[]) => Math.round(num(a[0])), floor: (a: unknown[]) => Math.floor(num(a[0])), ceil: (a: unknown[]) => Math.ceil(num(a[0])),
  min: (a: unknown[]) => Math.min(...a.map(num)), max: (a: unknown[]) => Math.max(...a.map(num)),
  date: (a: unknown[]) => a.length ? new Date(text(a[0])).toISOString() : new Date().toISOString(),
});
const methods = new Set(["toUpperCase", "toLowerCase", "trim", "trimStart", "trimEnd", "split", "join", "slice", "substring", "replace", "replaceAll", "includes", "startsWith", "endsWith", "indexOf", "charAt", "toFixed", "toString", "first", "last"]);
function method(self: unknown, name: string, args: unknown[]): unknown {
  if (!methods.has(name)) throw new ExprError(`Unsupported method '${name}'; callbacks/map/filter/find are not implemented`);
  if (name === "first" || name === "last" || name === "join") {
    if (!Array.isArray(self)) throw new ExprError(`${name} expects array`);
    return name === "first" ? self[0] : name === "last" ? self[self.length - 1] : self.map(text).join(args[0] === undefined ? "," : text(args[0]));
  }
  if (name === "slice" && Array.isArray(self)) return self.slice(num(args[0] ?? 0), args[1] === undefined ? undefined : num(args[1]));
  if (name === "includes" && Array.isArray(self)) return self.includes(args[0]);
  if (name === "toString") return text(self);
  if (name === "toFixed") { if (typeof self !== "number") throw new ExprError("toFixed expects number"); return self.toFixed(num(args[0] ?? 0)); }
  if (typeof self !== "string") throw new ExprError(`${name} expects string`);
  switch (name) {
    case "toUpperCase": return self.toUpperCase(); case "toLowerCase": return self.toLowerCase();
    case "trim": return self.trim(); case "trimStart": return self.trimStart(); case "trimEnd": return self.trimEnd();
    case "split": return self.split(text(args[0])); case "slice": return self.slice(num(args[0] ?? 0), args[1] === undefined ? undefined : num(args[1]));
    case "substring": return self.substring(num(args[0] ?? 0), args[1] === undefined ? undefined : num(args[1]));
    case "replace": return self.replace(text(args[0]), text(args[1])); case "replaceAll": {
      const search = text(args[0]), replacement = text(args[1]);
      if ((self.length + 1) * Math.max(1, replacement.length) > 262144) throw new ExprError("String expansion budget exceeded");
      return self.replaceAll(search, replacement);
    }
    case "includes": return self.includes(text(args[0])); case "startsWith": return self.startsWith(text(args[0])); case "endsWith": return self.endsWith(text(args[0]));
    case "indexOf": return self.indexOf(text(args[0])); case "charAt": return self.charAt(num(args[0] ?? 0));
    default: throw new ExprError(`Unsupported method '${name}'`);
  }
}
function tokenize(src: string): Token[] {
  if (src.length > 8192) throw new ExprError("Expression size budget exceeded");
  const tokens: Token[] = []; let i = 0;
  while (i < src.length) {
    if (tokens.length >= 2048) throw new ExprError("Token budget exceeded");
    const c = src[i]; if (/\s/.test(c)) { i++; continue; }
    if (c === '"' || c === "'") {
      const quote = c; let value = "", ended = false; i++;
      while (i < src.length) {
        const ch = src[i++]; if (ch === quote) { ended = true; break; }
        if (ch.charCodeAt(0) < 32) throw new ExprError("Unescaped control character");
        if (ch !== "\\") { value += ch; continue; }
        const escape = src[i++];
        const escapes: Record<string, string> = { n: "\n", r: "\r", t: "\t", b: "\b", f: "\f", "\\": "\\", '"': '"', "'": "'", "/": "/" };
        if (escape === "u") { const hex = src.slice(i, i + 4); if (!/^[\da-f]{4}$/i.test(hex)) throw new ExprError("Invalid unicode escape"); value += String.fromCharCode(parseInt(hex, 16)); i += 4; }
        else if (own(escapes, escape)) value += escapes[escape]; else throw new ExprError("Invalid string escape");
      }
      if (!ended) throw new ExprError("Unterminated string"); tokens.push({ kind: "string", value }); continue;
    }
    const numeric = src.slice(i).match(/^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/);
    if (numeric) { if (!Number.isFinite(Number(numeric[0]))) throw new ExprError("Invalid number"); tokens.push({ kind: "number", value: numeric[0] }); i += numeric[0].length; continue; }
    const id = src.slice(i).match(/^[A-Za-z_$\u0600-\u06ff][A-Za-z0-9_$\u0600-\u06ff]*/);
    if (id) { tokens.push({ kind: "id", value: id[0] }); i += id[0].length; continue; }
    const op = ["===", "!==", "?.", "==", "!=", ">=", "<=", "&&", "||", "??", "?", ":", ".", "[", "]", "(", ")", "{", "}", ",", "!", "+", "-", "*", "/", "%", ">", "<"].find(p => src.startsWith(p, i));
    if (!op) throw new ExprError(`Unsupported character at ${i}`); tokens.push({ kind: "op", value: op }); i += op.length;
  }
  return tokens;
}
class Parser {
  private index = 0; private depth = 0;
  constructor(private tokens: Token[]) {}
  peek(value: string): boolean { return this.tokens[this.index]?.value === value && this.tokens[this.index]?.kind === "op"; }
  eat(value?: string): Token { const t = this.tokens[this.index++]; if (!t || (value && (t.value !== value || t.kind !== "op"))) throw new ExprError(`Expected '${value ?? "expression"}'`); return t; }
  parse(): Ast { const n = this.expression(); if (this.index !== this.tokens.length) throw new ExprError("Unexpected token"); return n; }
  expression(min = 0): Ast {
    if (++this.depth > 48) throw new ExprError("Expression depth budget exceeded");
    let left: Ast;
    if (this.peek("!") || this.peek("-") || this.peek("+")) left = { kind: "unary", op: this.eat().value, value: this.expression(8) };
    else left = this.primary();
    for (;;) {
      const t = this.tokens[this.index];
      if (this.peek(".") || this.peek("?.") || this.peek("[")) {
        const op = this.eat().value; let key: Ast;
        if (op === "[" || (op === "?." && this.peek("["))) { if (op === "?.") this.eat("["); key = this.expression(); this.eat("]"); }
        else { const prop = this.eat(); if (prop.kind !== "id") throw new ExprError("Expected property name"); assertKey(prop.value); key = { kind: "literal", value: prop.value }; }
        left = { kind: "member", object: left, key, optional: op === "?." }; continue;
      }
      if (this.peek("(")) {
        if (left.kind === "id") { if (!own(functions, left.name)) throw new ExprError(`Unknown function '${left.name}'`); }
        else if (left.kind !== "member" || left.key.kind !== "literal" || !methods.has(String(left.key.value))) throw new ExprError("Unsupported callable/method; map/filter/find callbacks are not implemented");
        this.eat("("); left = { kind: "call", callee: left, args: this.list(")") }; continue;
      }
      const p = t?.kind === "op" ? precedence[t.value] : undefined;
      if (p !== undefined && p >= min) { this.eat(); left = { kind: "binary", op: t.value, left, right: this.expression(p + 1) }; continue; }
      if (min === 0 && this.peek("?")) { this.eat("?"); const yes = this.expression(); this.eat(":"); left = { kind: "conditional", test: left, yes, no: this.expression() }; }
      break;
    }
    this.depth--; return left;
  }
  list(end: string): Ast[] {
    const values: Ast[] = []; if (this.peek(end)) { this.eat(end); return values; }
    for (;;) { values.push(this.expression()); if (this.peek(end)) { this.eat(end); return values; } this.eat(","); if (this.peek(end)) { this.eat(end); return values; } }
  }
  primary(): Ast {
    const t = this.eat();
    if (t.kind === "string" || t.kind === "number") return { kind: "literal", value: t.kind === "number" ? Number(t.value) : t.value };
    if (t.kind === "id") {
      if (["null", "undefined", "true", "false"].includes(t.value)) return { kind: "literal", value: t.value === "null" ? null : t.value === "undefined" ? undefined : t.value === "true" };
      assertKey(t.value);
      if (!roots.has(t.value) && !own(functions, t.value)) throw new ExprError(`Unknown identifier '${t.value}'`);
      return { kind: "id", name: t.value };
    }
    if (t.value === "(") { const n = this.expression(); this.eat(")"); return n; }
    if (t.value === "[") return { kind: "array", values: this.list("]") };
    if (t.value === "{") {
      const entries: [string, Ast][] = [], keys = new Set<string>();
      if (this.peek("}")) { this.eat("}"); return { kind: "object", entries }; }
      for (;;) {
        const key = this.eat(); if (key.kind !== "id" && key.kind !== "string") throw new ExprError("Invalid object key");
        assertKey(key.value); if (keys.has(key.value)) throw new ExprError("Duplicate object key"); keys.add(key.value);
        this.eat(":"); entries.push([key.value, this.expression()]);
        if (this.peek("}")) { this.eat("}"); break; } this.eat(","); if (this.peek("}")) { this.eat("}"); break; }
      }
      return { kind: "object", entries };
    }
    throw new ExprError("Expected expression");
  }
}
type Budget = { operations: number };
function evaluate(n: Ast, scope: Record<string, unknown>, budget: Budget, depth = 0): unknown {
  if (++budget.operations > 10000 || depth > 64) throw new ExprError("Evaluation operation/depth budget exceeded");
  const run = (x: Ast) => evaluate(x, scope, budget, depth + 1);
  switch (n.kind) {
    case "literal": return n.value;
    case "id": if (!roots.has(n.name)) throw new ExprError("Functions must be called"); return own(scope, n.name) ? scope[n.name] : undefined;
    case "member": {
      const obj = run(n.object); if (obj == null) { if (n.optional) return undefined; throw new ExprError("Cannot access null/undefined"); }
      const keyValue = run(n.key); if (typeof keyValue !== "string" && typeof keyValue !== "number") throw new ExprError("Index must be string or number");
      const key = String(keyValue); assertKey(key);
      if ((typeof obj === "string" || Array.isArray(obj)) && key === "length") return obj.length;
      if (typeof obj === "string") return /^(0|[1-9]\d*)$/.test(key) ? obj[Number(key)] : undefined;
      if (!isRecord(obj) && !Array.isArray(obj)) throw new ExprError("Property access expects JSON object/array");
      return own(obj, key) ? (obj as Record<string, unknown>)[key] : undefined;
    }
    case "call": {
      const args = n.args.map(run); if (args.length > 64) throw new ExprError("Argument budget exceeded");
      const result = n.callee.kind === "id" ? functions[n.callee.name](args) : n.callee.kind === "member" && n.callee.key.kind === "literal" ? method(run(n.callee.object), String(n.callee.key.value), args) : undefined;
      return cloneData(result, { bytes: 262144 });
    }
    case "unary": { const value = run(n.value); return n.op === "!" ? !value : n.op === "-" ? -num(value) : num(value); }
    case "conditional": return run(n.test) ? run(n.yes) : run(n.no);
    case "array": return n.values.map(run);
    case "object": return Object.fromEntries(n.entries.map(([key, value]) => [key, run(value)]));
    case "binary": {
      const l = run(n.left); if (n.op === "&&") return l ? run(n.right) : l; if (n.op === "||") return l ? l : run(n.right); if (n.op === "??") return l == null ? run(n.right) : l;
      const r = run(n.right);
      switch (n.op) {
        case "===": return l === r; case "!==": return l !== r;
        case "==": case "!=": throw new ExprError("Loose equality is unsupported; use === or !==");
        case "+": return typeof l === "string" || typeof r === "string" ? text(l) + text(r) : num(l) + num(r);
        case "-": return num(l) - num(r); case "*": return num(l) * num(r); case "/": return num(l) / num(r); case "%": return num(l) % num(r);
        case "<": return typeof l === "string" && typeof r === "string" ? l < r : num(l) < num(r);
        case ">": return typeof l === "string" && typeof r === "string" ? l > r : num(l) > num(r);
        case "<=": return typeof l === "string" && typeof r === "string" ? l <= r : num(l) <= num(r);
        case ">=": return typeof l === "string" && typeof r === "string" ? l >= r : num(l) >= num(r);
        default: throw new ExprError("Unsupported operator");
      }
    }
  }
}
function parse(expr: string): Ast { return new Parser(tokenize(expr.trim().replace(/^=\s*/, ""))).parse(); }
export function validateExpression(expr: string): void { parse(expr); }
export function buildScope(ctx: { json?: unknown; nodeOutputs?: Record<string, unknown>; env?: Record<string, unknown>; vars?: Record<string, unknown> }): Record<string, unknown> {
  const outputs = cloneData(ctx.nodeOutputs ?? {}) as Record<string, unknown>;
  return { $json: cloneData(ctx.json ?? {}), $node: Object.fromEntries(Object.entries(outputs).map(([k, value]) => [k, { json: value }])), $env: cloneData(ctx.env ?? {}), $vars: cloneData(ctx.vars ?? {}), $now: new Date().toISOString() };
}
function execute(expr: string, scope: Record<string, unknown>, budget: Budget): unknown {
  try { return cloneData(evaluate(parse(expr), scope, budget), { bytes: 262144 }); }
  catch (error) { if (error instanceof ExprError) throw error; throw new ExprError(error instanceof Error ? error.message : "Invalid expression"); }
}
export function evalExpression(expr: string, scope: Record<string, unknown>): unknown { return execute(expr, cloneData(scope) as Record<string, unknown>, { operations: 0 }); }
function template(value: string, scope: Record<string, unknown>, budget: Budget): unknown {
  // Delimiters inside quoted strings are not recognized by this subset. Reject rather than mis-evaluate.
  const matches = [...value.matchAll(/\{\{([\s\S]*?)\}\}/g)];
  if (!matches.length) { if (value.includes("{{") || value.includes("}}")) throw new ExprError("Malformed template"); return value; }
  const trimmed = value.trim().replace(/^=\s*/, "");
  if (matches.length === 1 && trimmed === matches[0][0]) return execute(matches[0][1], scope, budget);
  let result = "", end = 0;
  for (const m of matches) { const chunk = value.slice(end, m.index); if (chunk.includes("{{") || chunk.includes("}}")) throw new ExprError("Malformed template"); result += chunk; const v = execute(m[1], scope, budget); if (v != null) result += text(v); end = m.index! + m[0].length; }
  result += value.slice(end); if (result.length > 262144) throw new ExprError("Template size budget exceeded"); return result;
}
export function resolveTemplate(value: unknown, scope: Record<string, unknown>): unknown { return typeof value === "string" ? template(value, cloneData(scope) as Record<string, unknown>, { operations: 0 }) : cloneData(value); }
export function resolveConfig(config: Record<string, unknown>, scope: Record<string, unknown>): Record<string, unknown> {
  const source = cloneData(config), safeScope = cloneData(scope) as Record<string, unknown>, budget = { operations: 0 };
  if (!isRecord(source)) throw new ExprError("Config must be an object");
  const walk = (v: unknown): unknown => typeof v === "string" ? template(v, safeScope, budget) : Array.isArray(v) ? v.map(walk) : isRecord(v) ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)])) : v;
  return cloneData(walk(source)) as Record<string, unknown>;
}
