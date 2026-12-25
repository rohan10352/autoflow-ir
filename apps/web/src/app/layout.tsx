import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = { title: "AutoFlow IR", description: "پلتفرم اتوماسیون گردش‌کار برای بازار ایران" };

const nav = [
  { href: "/workflows", label: "ورک‌فلوها" },
  { href: "/crm", label: "CRM" },
  { href: "/settings", label: "تنظیمات" },
];

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="fa" dir="rtl">
      <head>
        <link rel="stylesheet" href="https://cdn.jsdelivr.net/gh/rastikerdar/vazirmatn@v33.003/Vazirmatn-font-face.css" />
      </head>
      <body>
        <header className="flex items-center justify-between border-b border-slate-800 px-6 py-3">
          <a href="/" className="text-lg font-bold text-indigo-400">AutoFlow IR</a>
          <nav className="flex items-center gap-4 text-sm">
            {nav.map((n) => (
              <a key={n.href} href={n.href} className="text-slate-300 hover:text-white">{n.label}</a>
            ))}
            <button
              className="btn-ghost"
              onClick={() => { localStorage.removeItem("af_token"); localStorage.removeItem("af_refresh"); window.location.href = "/login"; }}
            >
              خروج
            </button>
          </nav>
        </header>
        <main className="mx-auto max-w-6xl px-6 py-6">{children}</main>
      </body>
    </html>
  );
}
