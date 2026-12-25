"use client";

import { useCallback, useEffect, useState } from "react";
import { api } from "@/lib/api";

interface Cred { id: string; name: string; type: string; metadata: Record<string, unknown> }
interface Gateway { id: string; provider: string; name: string; mode: string }
interface Wallet { id: string; chain: string; address: string; label: string | null }

const CRED_TYPES = ["telegram_bot", "github_pat", "http_secret", "zarinpal", "crypto_wallet", "api_key"];

export default function SettingsPage() {
  const [creds, setCreds] = useState<Cred[]>([]);
  const [gateways, setGateways] = useState<Gateway[]>([]);
  const [wallets, setWallets] = useState<Wallet[]>([]);
  const [nc, setNc] = useState({ name: "", type: "telegram_bot", secret: "{}" });
  const [note, setNote] = useState("");
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    try {
      const [c, g, w] = await Promise.all([
        api<{ credentials: Cred[] }>("/credentials"),
        api<{ gateways: Gateway[] }>("/payments/gateways"),
        api<{ wallets: Wallet[] }>("/payments/wallets"),
      ]);
      setCreds(c.credentials); setGateways(g.gateways); setWallets(w.wallets);
    } catch (e) { setError((e as Error).message); }
  }, []);
  useEffect(() => { void load(); }, [load]);

  async function addCredential() {
    setError(""); setNote("");
    try {
      const secret = JSON.parse(nc.secret) as Record<string, unknown>;
      const r = await api<{ credential: Cred }>("/credentials", {
        method: "POST", body: JSON.stringify({ name: nc.name, type: nc.type, secret }),
      });
      const ws = r.credential.metadata?.webhookSecret as string | undefined;
      if (ws) setNote(`اعتبارنامه تلگرام ساخته شد. هنگام setWebhook مقدار secret_token را این بگذارید: ${ws}`);
      setNc({ name: "", type: nc.type, secret: "{}" });
      await load();
    } catch (e) { setError((e as Error).message); }
  }

  return (
    <div className="space-y-4">
      {error && <p className="text-sm text-amber-400">{error}</p>}
      {note && <p className="card text-sm text-emerald-400">{note}</p>}

      <div className="card">
        <h2 className="mb-2 font-bold">اعتبارنامه‌ها (رمزنگاری AES-256-GCM؛ مقدار هرگز برنمی‌گردد)</h2>
        <div className="mb-3 flex flex-wrap items-end gap-2">
          <input className="input max-w-44" placeholder="نام" value={nc.name} onChange={(e) => setNc({ ...nc, name: e.target.value })} />
          <select className="input max-w-44" dir="ltr" value={nc.type} onChange={(e) => setNc({ ...nc, type: e.target.value })}>
            {CRED_TYPES.map((t) => <option key={t} value={t}>{t}</option>)}
          </select>
          <textarea className="input max-w-md font-mono" dir="ltr" rows={2} value={nc.secret} onChange={(e) => setNc({ ...nc, secret: e.target.value })} />
          <button className="btn" onClick={addCredential}>افزودن</button>
        </div>
        <table className="af">
          <thead><tr><th>نام</th><th>نوع</th><th>شناسه</th></tr></thead>
          <tbody>
            {creds.map((c) => (
              <tr key={c.id}>
                <td>{c.name}</td><td dir="ltr">{c.type}</td>
                <td className="font-mono text-xs" dir="ltr">{c.id}</td>
              </tr>
            ))}
            {creds.length === 0 && <tr><td colSpan={3} className="text-center text-slate-500">اعتبارنامه‌ای نیست</td></tr>}
          </tbody>
        </table>
      </div>

      <div className="card">
        <h2 className="mb-2 font-bold">درگاه‌های پرداخت (اسکلت فاز ۱)</h2>
        <table className="af">
          <thead><tr><th>نام</th><th>سرویس</th><th>حالت</th></tr></thead>
          <tbody>
            {gateways.map((g) => <tr key={g.id}><td>{g.name}</td><td dir="ltr">{g.provider}</td><td>{g.mode}</td></tr>)}
            {gateways.length === 0 && <tr><td colSpan={3} className="text-center text-slate-500">درگاهی ثبت نشده</td></tr>}
          </tbody>
        </table>
      </div>

      <div className="card">
        <h2 className="mb-2 font-bold">کیف‌پول‌های رمزارز</h2>
        <table className="af">
          <thead><tr><th>زنجیره</th><th>آدرس</th><th>برچسب</th></tr></thead>
          <tbody>
            {wallets.map((w) => <tr key={w.id}><td dir="ltr">{w.chain}</td><td className="font-mono text-xs" dir="ltr">{w.address}</td><td>{w.label ?? "—"}</td></tr>)}
            {wallets.length === 0 && <tr><td colSpan={3} className="text-center text-slate-500">کیفی ثبت نشده</td></tr>}
          </tbody>
        </table>
      </div>
    </div>
  );
}
