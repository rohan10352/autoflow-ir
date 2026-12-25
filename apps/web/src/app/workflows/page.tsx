"use client";

import { useCallback, useEffect, useState } from "react";
import { api } from "@/lib/api";

interface WfRow { id: string; name: string; status: string; version: number; syncState: string; updatedAt: string }

export default function WorkflowsPage() {
  const [rows, setRows] = useState<WfRow[]>([]);
  const [name, setName] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try { setRows((await api<{ workflows: WfRow[] }>("/workflows")).workflows); }
    catch (e) { setError((e as Error).message); }
  }, []);
  useEffect(() => { void load(); }, [load]);

  async function create() {
    if (!name.trim()) return;
    setBusy(true); setError("");
    try {
      const def = {
        schema: "autoflow.workflow/v1", name, version: 1,
        settings: { timezone: "Asia/Tehran", executionMode: "sequential", onError: "stop" },
        nodes: [{ key: "n1", type: "trigger.manual", name: "شروع", position: { x: 0, y: 0 }, config: {} }],
        edges: [],
      };
      await api("/workflows", { method: "POST", body: JSON.stringify({ name, definition: def }) });
      setName("");
      await load();
    } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  }

  async function importFile(file: File) {
    setBusy(true); setError("");
    try {
      const json = JSON.parse(await file.text());
      const r = await api<{ workflowId: string; warnings: string[]; unsupported: string[] }>("/workflows/import", {
        method: "POST", body: JSON.stringify({ json, format: "auto", save: true }),
      });
      if (r.warnings?.length) setError(`هشدارهای ایمپورت: ${r.warnings.join(" | ")}`);
      await load();
    } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  }

  async function activate(id: string, enable: boolean) {
    await api(`/workflows/${id}/activate`, { method: "POST", body: JSON.stringify({ enable }) });
    await load();
  }

  return (
    <div className="space-y-4">
      <div className="card flex flex-wrap items-end gap-3">
        <div className="grow">
          <label className="label">ورک‌فلوی جدید</label>
          <input className="input" placeholder="نام ورک‌فلو" value={name} onChange={(e) => setName(e.target.value)} />
        </div>
        <button className="btn" onClick={create} disabled={busy || !name.trim()}>ساخت</button>
        <label className="btn-ghost cursor-pointer">
          ایمپورت n8n / Make / Zapier
          <input type="file" accept=".json" className="hidden" onChange={(e) => { const f = e.target.files?.[0]; if (f) void importFile(f); }} />
        </label>
      </div>
      {error && <p className="text-sm text-amber-400">{error}</p>}
      <div className="card overflow-x-auto">
        <table className="af">
          <thead><tr><th>نام</th><th>وضعیت</th><th>نسخه</th><th>همگام‌سازی GitHub</th><th>عملیات</th></tr></thead>
          <tbody>
            {rows.map((w) => (
              <tr key={w.id}>
                <td><a className="text-indigo-400 hover:underline" href={`/workflows/editor?id=${w.id}`}>{w.name}</a></td>
                <td><span className={`badge ${w.status === "active" ? "bg-emerald-800" : w.status === "paused" ? "bg-amber-800" : "bg-slate-800"}`}>{w.status}</span></td>
                <td>v{w.version}</td>
                <td>{w.syncState}</td>
                <td className="space-x-2 space-x-reverse">
                  <a className="btn-ghost" href={`/workflows/editor?id=${w.id}`}>ویرایشگر</a>
                  {w.status === "active"
                    ? <button className="btn-ghost" onClick={() => activate(w.id, false)}>توقف</button>
                    : <button className="btn" onClick={() => activate(w.id, true)}>فعال‌سازی</button>}
                </td>
              </tr>
            ))}
            {rows.length === 0 && <tr><td colSpan={5} className="text-center text-slate-500">هنوز ورک‌فلویی نیست</td></tr>}
          </tbody>
        </table>
      </div>
    </div>
  );
}
