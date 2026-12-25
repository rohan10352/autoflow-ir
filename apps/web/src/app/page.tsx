export default function Home() {
  return (
    <div className="card">
      <h1 className="mb-2 text-2xl font-bold">AutoFlow IR</h1>
      <p className="text-slate-400">
        پلتفرم اتوماسیون گردش‌کار — با CRM داخلی، ایمپورتر n8n/Make/Zapier، نودهای تلگرام و همگام‌سازی GitHub.
      </p>
      <div className="mt-4 flex gap-3">
        <a className="btn" href="/login">ورود</a>
        <a className="btn-ghost" href="/workflows">ورک‌فلوها</a>
      </div>
    </div>
  );
}
