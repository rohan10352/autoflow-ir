# AutoFlow IR

پلتفرم اتوماسیون گردش‌کار برای بازار ایران — جایگزین n8n/Make/Zapier با CRM داخلی، ایمپورتر جهانی، نودهای تلگرام و همگام‌سازی GitHub. کاملاً روی پلن‌های رایگان (Cloudflare Workers + Pages، Supabase Postgres) و قابل انتقال به میزبانی ایرانی.

## معماری (خلاصه)

- **API**: Fastify روی Cloudflare Worker (`autoflow-api`) — Node.js compat با `enable_nodejs_http_server_modules` (compat date ≥ 2025-09-01)، ورودی `handleAsNodeRequest(8787, request)` از `cloudflare:node`.
- **Web**: Next.js (App Router) با `output: "export"` روی Cloudflare Pages (`autoflow-web`) — RTL فارسی، React Flow.
- **DB**: Supabase Postgres با Drizzle ORM و درایور postgres.js (`prepare: false`). SQL مهاجرت‌ها منبع حقیقت است (`db/migrations/`).
- **صف**: جدول `jobs` در همان Postgres با `FOR UPDATE SKIP LOCKED`؛ کرون Worker هر دقیقه صف را می‌کارد، تریگرهای زمان‌بندی‌شده را می‌سازد، jobهای مرده را بازیابی و ردیف‌های قدیمی را پاک می‌کند. هیچ سرویس صف خارجی وجود ندارد.
- **امنیت**: JWT ۱۵ دقیقه‌ای + refresh تک‌مصرف، RBAC بر اساس عضویت فضای کاری، رمزهای عبور PBKDF2، اعتبارنامه‌ها با AES-256-GCM مهر و موم می‌شوند و هرگز از API برگردانده نمی‌شوند، وب‌هوک‌ها با امضا (HMAC تلگرام/GitHub) و idempotency با کلید یکتا.
- **Supabase hardening**: RLS بدون policy روی همه جدول‌ها + revoke از anon/authenticated — REST خودکار Supabase بسته است.

## اجرای محلی

```bash
# 1) Postgres محلی
docker compose up -d
# 2) متغیرها
cp .env.example .env   # DATABASE_URL=postgresql://postgres:devpass@localhost:5433/autoflow
# 3) مهاجرت
pnpm install && pnpm db:migrate
# 4) API (محلی، بدون wrangler)
pnpm --filter @autoflow/api dev     # wrangler dev روی 8787
# 5) وب
pnpm --filter @autoflow/web dev     # next dev روی 3000
```

## دیپلوی (فاز ۳)

1. ریپو GitHub + secrets طبق لیست بالای `.github/workflows/deploy.yml`.
2. push به `main` → Actions می‌سازد و منتشر می‌کند.
3. دامنه سفارشی: زیردامنه انتخابی را به Pages project (`autoflow-web`) و `autoflow-api.<zone>` را به Worker وصل کنید.

## نودهای فاز ۱

`trigger.manual|webhook|schedule|telegram|github` · `logic.if|switch|filter|set|merge` · `action.delay|http` · `action.telegram.sendMessage|sendPhoto|editMessageText|deleteMessage|answerCallbackQuery` · `action.crm.createContact|findContact|createDeal|updateDealStage` · `action.github.readFile|writeFile|createIssue` · `action.payment.createLink|verify` (اسکلت) · `action.unsupported` (نگهدارنده ایمپورت)

عبارات: `={{ … }}` (کل مقدار، تایپ‌دار) و `{{ … }}` (داخل متن) با متغیرهای `$json`, `$node.<key>.json`, `$env`, `$now` — پارسر امن بدون `eval`.

## محدودیت‌های شناخته‌شده (صادقانه)

- اجرای کد کاربر (code node) وجود ندارد — Workers بدون `unsafe-eval`؛ هنگام ایمپورت به `action.unsupported` تبدیل می‌شود.
- `logic.loop` در فاز ۱ نیست؛ ایمپورت آن به placeholder تبدیل می‌شود.
- side effects در executor حداقل یک‌بار (at-least-once) است — retry ممکن است یک نود را دوباره اجرا کند؛ برای نودهای غیر idempotent احتیاط کنید.
- درگاه‌های پرداخت اسکلت هستند (فقط ثبت ledger و لینک sandbox)؛ ادغام واقعی ZarinPal/IDPay در فاز بعد.
- ایمپورتر Make/Zapier best-effort است؛ شرط‌های Router بازسازی نمی‌شوند و همه guessها به‌صورت warning گزارش می‌شوند.
- سقف CPU پلن رایگان Workers (۱۰ms) برای ورک‌فلوهای سنگین ممکن است کفایت نکند — بعد از استقرار با `wrangler tail` اندازه‌گیری شود.
