"use client";

import { useState } from "react";
import { api, setAuth } from "@/lib/api";

export default function LoginPage() {
  const [mode, setMode] = useState<"login" | "bootstrap">("login");
  const [form, setForm] = useState({ email: "", password: "", fullName: "", workspaceName: "فضای کاری من" });
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true); setError("");
    try {
      if (mode === "bootstrap") {
        const r = await api<{ accessToken: string }>("/auth/bootstrap", { method: "POST", body: JSON.stringify(form) });
        setAuth(r.accessToken, "");
      } else {
        const r = await api<{ accessToken: string; refreshToken: string }>("/auth/login", {
          method: "POST",
          body: JSON.stringify({ email: form.email, password: form.password }),
        });
        setAuth(r.accessToken, r.refreshToken);
      }
      window.location.href = "/workflows";
    } catch (err) {
      const msg = (err as Error).message;
      if (msg.includes("already_bootstrapped")) { setMode("login"); setError("حساب قبلاً ساخته شده؛ وارد شوید."); }
      else setError(msg);
    } finally { setBusy(false); }
  }

  return (
    <div className="mx-auto max-w-md">
      <form onSubmit={submit} className="card space-y-3">
        <h1 className="text-xl font-bold">{mode === "bootstrap" ? "راه‌اندازی اولیه" : "ورود"}</h1>
        {mode === "bootstrap" && (
          <>
            <div><label className="label">نام و نام خانوادگی</label>
              <input className="input" value={form.fullName} onChange={(e) => setForm({ ...form, fullName: e.target.value })} required /></div>
            <div><label className="label">نام فضای کاری</label>
              <input className="input" value={form.workspaceName} onChange={(e) => setForm({ ...form, workspaceName: e.target.value })} /></div>
          </>
        )}
        <div><label className="label">ایمیل</label>
          <input className="input" type="email" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} required /></div>
        <div><label className="label">رمز عبور {mode === "bootstrap" && "(حداقل ۱۰ نویسه)"}</label>
          <input className="input" type="password" value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} required minLength={mode === "bootstrap" ? 10 : 1} /></div>
        {error && <p className="text-sm text-rose-400">{error}</p>}
        <button className="btn w-full" disabled={busy}>{busy ? "..." : mode === "bootstrap" ? "ساخت حساب مدیر" : "ورود"}</button>
        <button type="button" className="w-full text-xs text-slate-400 underline"
          onClick={() => setMode(mode === "login" ? "bootstrap" : "login")}>
          {mode === "login" ? "اولین اجراست؟ راه‌اندازی حساب مدیر" : "بازگشت به ورود"}
        </button>
      </form>
    </div>
  );
}
