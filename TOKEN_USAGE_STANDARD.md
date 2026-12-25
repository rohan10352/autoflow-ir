# استاندارد استفاده از توکن (токن) — همه پروژه‌ها

این فایل standardized است و در تمام پروژه‌ها لازم است رعایت شود.

## 1. ابزارها (نصب‌شده و فعال)

| ابزار | نسخه | نقش |
|------|------|-----|
| **Caveman** | 5.1.0 | کم کردن توکن پاسخries، ف.ReadLess (trim-2)، Bloks، Auto مدل، awareness ورودی/خروجی |
| **RTK** | 1.3.0 | فشرده‌سازی خروجی دستورات CLI قبل از خواندن توسط Ajan |

## 2. قوانین RTK (زامی)

- هر دستور خارجی را با پیشوند `rtk` اجرا کنید: `rtk git status`, `rtk npm run build`, `rtk ls src/`
- در زنجیره‌ای از دستورات هر کدام را پیشوند دهید: `rtk git add . && rtk git commit -m "msg"`
- Shell builtins را پیشوند ندهید: `test`, `[`, `read`, `cd`, `echo`, `export`, `eval`, `source`, `printf`
- در صورت عدم قابلیت-Aus.Parse خروجی choked، از `rtk bypass <cmd>` استفاده کنید
- برای غیرفعال‌سازی موقت یک دستور: `RTK_DISABLED=1 <cmd>`
- بررسی बचت‌شده‌ها: `rtk gain`, `rtk gain --history`

## 3. قوانین Caveman (زامی)

- پاسخ‌ها کوتاه و فاقد salutations باشند (راهنمای caveman voice)
- خروجی ابزارها قبل از خواندن توسط trim-2 فشرده می‌شود
- برای بررسی وضعیت: `caveman status`
- برای نصب/به‌روزرسانی: `caveman setup --install`

## 4. قاعده توکن

همه درخواست‌ها و پاسخ‌ها باید به اندازه امکان با حداقل توکن قابل فهم باشند. کد، مسیرها، خطاها و دستورات دقیق و کامل باقی می‌مانند؛ چت، salutations، و تکرار حذف می‌شوند.

## 5. فایل‌ها مرتبط

- `.kilocode/rules/rtk-rules.md` — قوانین RTK برای این پروژه
- `caveman status` — وضعیت caveman در هر جلسه
