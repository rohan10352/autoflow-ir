"use client";

import { Suspense, useCallback, useEffect, useMemo, useState } from "react";
import { useSearchParams } from "next/navigation";
import {
  ReactFlow, Background, Controls, MiniMap,
  useNodesState, useEdgesState,
  addEdge, type Connection, type Edge, type Node, type NodeProps, Handle, Position,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { api } from "@/lib/api";
import type { WorkflowDefinition, WFNode } from "@autoflow/core";

// Lightweight palette (kept in the web app so the engine's DB deps stay server-side).
const PALETTE = [
  "trigger.manual", "trigger.webhook", "trigger.schedule", "trigger.telegram", "trigger.github",
  "logic.if", "logic.switch", "logic.filter", "logic.set", "logic.merge", "action.delay", "action.http",
  "action.telegram.sendMessage", "action.telegram.sendPhoto",
  "action.crm.createContact", "action.crm.findContact", "action.crm.createDeal", "action.crm.updateDealStage",
  "action.github.readFile", "action.github.writeFile", "action.github.createIssue",
  "action.payment.createLink", "action.payment.verify", "action.unsupported",
];

const PORTS: Record<string, string[]> = {
  "logic.if": ["true", "false"],
  "logic.filter": ["pass"],
  "logic.switch": ["out0", "out1", "out2", "out3"],
};

function FlowNode({ data, selected }: NodeProps) {
  const type = String((data as Record<string, unknown>).type ?? "");
  const ports = PORTS[type];
  return (
    <div className={`rounded-md border px-3 py-2 text-xs ${selected ? "border-indigo-400 bg-slate-800" : "border-slate-600 bg-slate-900"}`}>
      <Handle type="target" position={Position.Top} />
      <div className="font-medium text-slate-100">{String((data as Record<string, unknown>).label ?? type)}</div>
      <div className="text-slate-400" dir="ltr">{type}</div>
      {ports?.map((p, i) => (
        <Handle key={p} id={p} type="source" position={Position.Bottom} style={{ left: `${((i + 1) / (ports.length + 1)) * 100}%` }} />
      ))}
      {!ports && <Handle type="source" position={Position.Bottom} />}
    </div>
  );
}

const nodeTypes = { af: FlowNode };

function EditorInner() {
  const params = useSearchParams();
  const id = params.get("id") ?? "";
  const [nodes, setNodes, onNodesChange] = useNodesState<Node>([]);
  const [edges, setEdges, onEdgesChange] = useEdgesState<Edge>([]);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [configText, setConfigText] = useState("{}");
  const [meta, setMeta] = useState<{ status?: string; version?: number; syncState?: string }>({});
  const [msg, setMsg] = useState("");
  const [sync, setSync] = useState({ repo: "", branch: "main", credentialId: "" });

  const selected = useMemo(() => nodes.find((n) => n.id === selectedKey), [nodes, selectedKey]);

  useEffect(() => {
    if (!id) return;
    void (async () => {
      const r = await api<{ workflow: { name: string; definition: WorkflowDefinition; status: string; version: number; syncState: string; githubRepo: string | null; githubBranch: string | null; githubPath: string | null } }>(`/workflows/${id}`);
      setName(r.workflow.name);
      setMeta({ status: r.workflow.status, version: r.workflow.version, syncState: r.workflow.syncState });
      setSync({ repo: r.workflow.githubRepo ?? "", branch: r.workflow.githubBranch ?? "main", credentialId: "" });
      setNodes(r.workflow.definition.nodes.map((n) => ({
        id: n.key, type: "af", position: { x: n.position.x, y: n.position.y },
        data: { label: n.name, type: n.type, config: n.config },
      })));
      setEdges(r.workflow.definition.edges.map((e) => ({
        id: e.id, source: e.source, target: e.target, sourceHandle: e.sourcePort ?? "main",
      })));
    })().catch((e) => setMsg((e as Error).message));
  }, [id, setNodes, setEdges]);

  const onConnect = useCallback((c: Connection) => setEdges((eds) => addEdge({ ...c, id: `e${Date.now()}` }, eds)), [setEdges]);

  function buildDefinition(): WorkflowDefinition {
    return {
      schema: "autoflow.workflow/v1",
      name: name || "بدون نام",
      version: meta.version ?? 1,
      settings: { timezone: "Asia/Tehran", executionMode: "sequential", onError: "stop" },
      nodes: nodes.map((n) => {
        const d = n.data as { label: string; type: string; config: Record<string, unknown> };
        let config = d.config ?? {};
        if (n.id === selectedKey) { try { config = JSON.parse(configText) as Record<string, unknown>; } catch { /* keep old */ } }
        return { key: n.id, type: d.type, name: d.label, position: n.position, config };
      }),
      edges: edges.map((e, i) => ({ id: e.id ?? `e${i}`, source: e.source, target: e.target, sourcePort: (e.sourceHandle as string) ?? "main" })),
    };
  }

  async function save() {
    setMsg("");
    try {
      const r = await api<{ workflow: { version: number } }>(`/workflows/${id}`, {
        method: "PUT", body: JSON.stringify({ name, definition: buildDefinition(), expectedVersion: meta.version }),
      });
      setMeta((m) => ({ ...m, version: r.workflow.version }));
      setMsg("ذخیره شد ✓");
    } catch (e) { setMsg((e as Error).message); }
  }

  async function toggleActive() {
    const enable = meta.status !== "active";
    const r = await api<{ workflow: { status: string } }>(`/workflows/${id}/activate`, { method: "POST", body: JSON.stringify({ enable }) });
    setMeta((m) => ({ ...m, status: r.workflow.status }));
    setMsg(enable ? "فعال شد — وب‌هوک‌ها و کرون آماده‌اند" : "متوقف شد");
  }

  async function runTest() {
    setMsg("");
    try {
      await save();
      const r = await api<{ executionId: string }>(`/workflows/${id}/run`, { method: "POST", body: JSON.stringify({ mode: "test", payload: { test: true } }) });
      setMsg(`اجرای تست: ${r.executionId}`);
    } catch (e) { setMsg((e as Error).message); }
  }

  function addNode(type: string) {
    const key = `n${Date.now().toString(36)}`;
    setNodes((ns) => [...ns, { id: key, type: "af", position: { x: 80 + ns.length * 40, y: 80 + (ns.length % 4) * 90 }, data: { label: type, type, config: {} } }]);
    setSelectedKey(key); setConfigText("{}");
  }

  function selectNode(key: string | null) {
    setSelectedKey(key);
    if (!key) return;
    const n = nodes.find((x) => x.id === key);
    if (n) setConfigText(JSON.stringify((n.data as { config: unknown }).config ?? {}, null, 2));
  }

  async function syncConnect() {
    setMsg("");
    try {
      await api(`/workflows/${id}/sync/connect`, { method: "POST", body: JSON.stringify(sync) });
      setMsg("اتصال GitHub ثبت شد — برای ارسال، Push بزنید");
    } catch (e) { setMsg((e as Error).message); }
  }
  async function syncPush() {
    setMsg("");
    try { await save(); await api(`/workflows/${id}/sync/push`, { method: "POST" }); setMsg("به GitHub ارسال شد ✓"); }
    catch (e) { setMsg((e as Error).message); }
  }
  async function syncPull() {
    setMsg("");
    try { const r = await api<{ status: string }>(`/workflows/${id}/sync/pull`, { method: "POST" }); setMsg(`pull: ${r.status}`); window.location.reload(); }
    catch (e) { setMsg((e as Error).message); }
  }

  return (
    <div className="space-y-3">
      <div className="card flex flex-wrap items-center gap-2">
        <input className="input max-w-xs" value={name} onChange={(e) => setName(e.target.value)} />
        <span className="badge bg-slate-800">{meta.status ?? ""} · v{meta.version ?? ""} · sync: {meta.syncState ?? ""}</span>
        <button className="btn" onClick={save}>ذخیره</button>
        <button className="btn-ghost" onClick={toggleActive}>{meta.status === "active" ? "توقف" : "فعال‌سازی"}</button>
        <button className="btn-ghost" onClick={runTest}>اجرای تست</button>
        {msg && <span className="text-sm text-amber-400">{msg}</span>}
      </div>

      <div className="flex gap-3">
        <div className="card w-52 shrink-0 space-y-1 overflow-y-auto" style={{ maxHeight: 480 }}>
          <div className="label">جعبه‌ابزار (کلیک = افزودن)</div>
          {PALETTE.map((t) => (
            <button key={t} className="btn-ghost w-full text-right" dir="ltr" onClick={() => addNode(t)}>{t}</button>
          ))}
        </div>

        <div className="grow" style={{ height: 480 }}>
          <ReactFlow
            nodes={nodes} edges={edges}
            onNodesChange={onNodesChange} onEdgesChange={onEdgesChange} onConnect={onConnect}
            nodeTypes={nodeTypes}
            onNodeClick={(_, n) => selectNode(n.id)}
            onPaneClick={() => selectNode(null)}
            fitView
          >
            <Background /><Controls /><MiniMap pannable />
          </ReactFlow>
        </div>

        <div className="card w-72 shrink-0 space-y-2">
          <div className="label">بازرس نود</div>
          {selected ? (
            <>
              <div className="text-sm" dir="ltr">{String((selected.data as { type: string }).type)}</div>
              <input className="input" value={String((selected.data as { label: string }).label)}
                onChange={(e) => setNodes((ns) => ns.map((n) => n.id === selected.id ? { ...n, data: { ...n.data, label: e.target.value } } : n))} />
              <label className="label">پیکربندی (JSON + عبارات {'{{ ... }}'})</label>
              <textarea className="input font-mono" dir="ltr" rows={12} value={configText} onChange={(e) => setConfigText(e.target.value)} />
            </>
          ) : <p className="text-xs text-slate-500">یک نود را انتخاب کنید</p>}

          <hr className="border-slate-800" />
          <div className="label">همگام‌سازی GitHub</div>
          <input className="input" dir="ltr" placeholder="owner/repo" value={sync.repo} onChange={(e) => setSync({ ...sync, repo: e.target.value })} />
          <input className="input" dir="ltr" placeholder="branch" value={sync.branch} onChange={(e) => setSync({ ...sync, branch: e.target.value })} />
          <input className="input" dir="ltr" placeholder="credentialId (github_pat)" value={sync.credentialId} onChange={(e) => setSync({ ...sync, credentialId: e.target.value })} />
          <div className="flex gap-2">
            <button className="btn-ghost" onClick={syncConnect}>اتصال</button>
            <button className="btn-ghost" onClick={syncPush}>Push</button>
            <button className="btn-ghost" onClick={syncPull}>Pull</button>
          </div>
        </div>
      </div>
    </div>
  );
}

export default function EditorPage() {
  return <Suspense fallback={<p className="text-slate-400">بارگیری…</p>}><EditorInner /></Suspense>;
}
