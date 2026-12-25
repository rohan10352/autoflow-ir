"use client";

import { useCallback, useEffect, useState } from "react";
import { api } from "@/lib/api";

interface Contact { id: string; firstName: string; lastName: string | null; email: string | null; phone: string | null; status: string }
interface Stage { id: string; name: string; kind: string }
interface Pipeline { id: string; name: string; stages: Stage[] }
interface Deal { id: string; title: string; stageId: string; valueMinor: number; currency: string; status: string }

export default function CrmPage() {
  const [contacts, setContacts] = useState<Contact[]>([]);
  const [pipelines, setPipelines] = useState<Pipeline[]>([]);
  const [deals, setDeals] = useState<Deal[]>([]);
  const [nc, setNc] = useState({ firstName: "", email: "", phone: "" });
  const [nd, setNd] = useState({ title: "", pipelineId: "", stageId: "", valueMinor: 0 });
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    try {
      const [c, p, d] = await Promise.all([
        api<{ contacts: Contact[] }>("/crm/contacts"),
        api<{ pipelines: Pipeline[] }>("/crm/pipelines"),
        api<{ deals: Deal[] }>("/crm/deals"),
      ]);
      setContacts(c.contacts); setPipelines(p.pipelines); setDeals(d.deals);
      setNd((prev) => {
        if (prev.pipelineId && prev.stageId) return prev;
        const pipe = p.pipelines[0];
        return { ...prev, pipelineId: pipe?.id ?? "", stageId: pipe?.stages[0]?.id ?? "" };
      });
    } catch (e) { setError((e as Error).message); }
  }, []);
  useEffect(() => { void load(); }, [load]);

  async function addContact() {
    if (!nc.firstName.trim()) return;
    await api("/crm/contacts", { method: "POST", body: JSON.stringify(nc) });
    setNc({ firstName: "", email: "", phone: "" }); await load();
  }
  async function addDeal() {
    if (!nd.title.trim() || !nd.pipelineId || !nd.stageId) return;
    await api("/crm/deals", { method: "POST", body: JSON.stringify(nd) });
    setNd({ ...nd, title: "", valueMinor: 0 }); await load();
  }
  async function moveDeal(id: string, stageId: string) {
    await api(`/crm/deals/${id}`, { method: "PUT", body: JSON.stringify({ stageId }) });
    await load();
  }
  async function addPipeline() {
    await api("/crm/pipelines", { method: "POST", body: JSON.stringify({ name: `پایپ‌لاین ${pipelines.length + 1}` }) });
    await load();
  }

  const pipeline = pipelines.find((p) => p.id === nd.pipelineId);

  return (
    <div className="space-y-4">
      {error && <p className="text-sm text-amber-400">{error}</p>}

      <div className="card">
        <h2 className="mb-2 font-bold">مخاطبین</h2>
        <div className="mb-3 flex flex-wrap items-end gap-2">
          <input className="input max-w-40" placeholder="نام" value={nc.firstName} onChange={(e) => setNc({ ...nc, firstName: e.target.value })} />
          <input className="input max-w-52" placeholder="ایمیل" dir="ltr" value={nc.email} onChange={(e) => setNc({ ...nc, email: e.target.value })} />
          <input className="input max-w-40" placeholder="موبایل" dir="ltr" value={nc.phone} onChange={(e) => setNc({ ...nc, phone: e.target.value })} />
          <button className="btn" onClick={addContact}>افزودن</button>
        </div>
        <table className="af">
          <thead><tr><th>نام</th><th>ایمیل</th><th>موبایل</th><th>وضعیت</th></tr></thead>
          <tbody>
            {contacts.map((c) => (
              <tr key={c.id}><td>{c.firstName} {c.lastName ?? ""}</td><td dir="ltr">{c.email ?? "—"}</td><td dir="ltr">{c.phone ?? "—"}</td><td>{c.status}</td></tr>
            ))}
            {contacts.length === 0 && <tr><td colSpan={4} className="text-center text-slate-500">مخاطبی نیست</td></tr>}
          </tbody>
        </table>
      </div>

      <div className="card">
        <div className="mb-2 flex items-center justify-between">
          <h2 className="font-bold">معاملات (کانبان)</h2>
          <button className="btn-ghost" onClick={addPipeline}>پایپ‌لاین جدید</button>
        </div>
        <div className="mb-3 flex flex-wrap items-end gap-2">
          <input className="input max-w-52" placeholder="عنوان معامله" value={nd.title} onChange={(e) => setNd({ ...nd, title: e.target.value })} />
          <select className="input max-w-44" value={nd.pipelineId} onChange={(e) => setNd({ ...nd, pipelineId: e.target.value, stageId: "" })}>
            {pipelines.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
          <select className="input max-w-44" value={nd.stageId} onChange={(e) => setNd({ ...nd, stageId: e.target.value })}>
            {pipeline?.stages.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
          </select>
          <input className="input max-w-36" type="number" placeholder="مبلغ (ریال)" value={nd.valueMinor} onChange={(e) => setNd({ ...nd, valueMinor: Number(e.target.value) })} />
          <button className="btn" onClick={addDeal}>افزودن</button>
        </div>
        <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
          {pipeline?.stages.map((s) => (
            <div key={s.id} className="rounded-md border border-slate-800 bg-slate-950 p-2">
              <div className="mb-2 text-xs text-slate-400">{s.name}</div>
              {deals.filter((d) => d.stageId === s.id).map((d) => (
                <div key={d.id} className="mb-2 rounded bg-slate-900 p-2 text-xs">
                  <div className="mb-1">{d.title}</div>
                  <div className="text-slate-400" dir="ltr">{d.valueMinor.toLocaleString("fa-IR")} {d.currency}</div>
                  <select className="input mt-1 text-xs" value={d.stageId} onChange={(e) => moveDeal(d.id, e.target.value)}>
                    {pipeline.stages.map((s2) => <option key={s2.id} value={s2.id}>{s2.name}</option>)}
                  </select>
                </div>
              ))}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
