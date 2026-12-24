# HeadshotProMax — General System Design

Upload 3–12 selfies, pay **$20 once**, get **8 professional AI headshots**.
Live: https://headshotpromax.onrender.com (custom domain `headshotpromax.com` pending DNS).

![System design diagram](system-design.svg)

> Diagram source: [`system-design.svg`](system-design.svg) (renders inline on GitHub).
> A PNG render (`system-design.png`) is kept alongside it in the working copy.

## 1. Architecture at a glance

| Layer | Technology | Notes |
|---|---|---|
| Frontend | React + Vite SPA (`src/App.jsx`) | Landing, create flow, My creations (`/my`), support (`/support`), admin (`/admin`), login (`/login`), privacy/terms, 404. Dark uniform design system (`src/styles.css`). |
| Backend | Express (`server/index.js`) | Single Render web service serves the built SPA **and** the API. Health check `GET /api/health`. |
| Hosting | Render (free tier, Oregon) | Build `npm install --include=dev && npm run build`, start `npm start`. Auto-deploy on push to `main`. |
| Auth / DB / Storage | Supabase | Email/password auth, Postgres, private Storage buckets. |
| Payments | Stripe Checkout (**planned, not live**) | $20 one-time; webhook triggers generation. Admin account checks out free. |
| AI generation | Provider cascade (below) | Modal > Kaggle > Cloudflare, submit failures cascade. |

## 2. Frontend

- **Create flow:** pick style (Corporate / Creative / LinkedIn / Executive — example
  portraits are AI-generated fictional people, labeled "AI example"), background, outfit;
  upload 3–12 selfies; phase-aware spinner (Creating order → Uploading → Starting checkout);
  green banners: *don't close the tab while uploading*, then *you can close the browser —
  results in My creations in 15–30 minutes*.
- **IndexedDB draft (`src/draftStore.js`):** selected selfies + look auto-save on-device
  (24h expiry) **before** login, so logging in mid-flow restores the uploads — no re-upload.
  Draft clears after successful upload; kept on failure so retry doesn't lose photos.
  Per-device/browser only.
- **Navigation:** shared nav on every page — Home always; My creations when logged in
  (landing ↔ creations both ways); Support; Create; Log out. "← Back to home" after creation.
- **Runtime config:** frontend fetches Supabase URL + anon key from `GET /api/config`,
  so keys can rotate without a rebuild.

## 3. Backend API (Express on Render)

| Method | Route | Purpose |
|---|---|---|
| GET | `/api/health` | Config status, active generation provider |
| GET | `/api/config` | Public frontend config (Supabase URL + anon key) |
| POST | `/api/orders` | Create order `{style, background, outfit}` (login required) |
| POST | `/api/orders/:id/uploads` | Multipart `selfies` (3–12) → private bucket |
| POST | `/api/orders/:id/checkout` | Stripe Checkout ($20) or admin-free → triggers generation |
| POST | `/api/orders/:id/retry` | Retry a failed generation |
| GET | `/api/orders/:id` | Status + signed result URLs when ready (UUID link is the access key, email masked) |
| GET | `/api/my/orders` | Logged-in user's orders + signed result URLs |
| POST | `/api/stripe/webhook` | `checkout.session.completed` → mark paid, trigger generation |
| POST | `/api/modal/callback` | Modal results (shared-secret verified) |
| POST | `/api/kaggle/callback` | Kaggle results (shared-secret verified) |
| POST / GET | `/api/support/tickets` | File a ticket (rate-limited) / list own tickets |
| GET / PATCH | `/api/admin/tickets[/:id]` | Admin: list tickets, close/reopen |
| GET | `/api/admin/logs` | Admin: recent orders + generation events |

Cross-cutting: per-IP in-memory rate limits, upload validation, auth middleware
(`requireAuth` / `requireAdmin`), best-effort event logging to `generation_logs`.

## 4. Data (Supabase)

- **Tables:** `orders`, `uploads`, `results`, `profiles`, `generation_logs`,
  `support_tickets` (see `supabase/schema.sql`; re-run it in the SQL Editor to apply).
- **RLS:** users read only their own orders/profile/tickets; the server writes with the
  service-role key (server env only, never in frontend code).
- **Storage:** private `selfies` and `results` buckets; downloads via short-lived signed URLs.
- **Order state machine:** `created → uploaded → checkout → generating → ready | failed`
  (failed orders expose a retry button and a support-ticket link prefilled with the order id).
- Support tickets currently fall back to `generation_logs` storage until `schema.sql`
  is re-run to create `support_tickets`; the code switches automatically, nothing is lost.

## 5. AI generation — provider cascade

Preference order **Modal > Kaggle > Cloudflare**; if submitting to one fails, the server
automatically falls through to the next. `GET /api/health` reports the active provider.

### 5.1 Modal (preferred when configured, currently inactive)
Per-customer DreamBooth LoRA on SDXL (`modal_app/`), T4 GPU, ~$0.20–0.40/order,
results via `POST /api/modal/callback`. Blocked today: Modal requires a payment method
on file for any GPU function despite Starter free credits.

### 5.2 Kaggle (active test path, free)
Same SDXL LoRA recipe on Kaggle's free T4 kernels (`kaggle_app/kernel.py`):

1. Server pushes a **private** script kernel `hpm-<order>` per order via the Kaggle API
   (Bearer token auth), with order config injected (2h signed selfie URLs, style, callback).
2. **Model-mount cache:** SDXL base + fp16-fix VAE are attached as Kaggle models
   (`modelDataSources`) and mount read-only under `/kaggle/input` — no ~6.5 GB download
   per run. Kernel discovers weights by structure and falls back to Hugging Face if absent.
3. Kernel uses Kaggle's preinstalled torch/diffusers stack (normally zero pip installs),
   center-crops selfies, trains a DreamBooth LoRA (rank 16), generates 8 headshots.
4. Results POST back to `/api/kaggle/callback` (base64 JPEGs, secret-verified, retried);
   kernel deletes selfies + LoRA afterwards.
5. Typical order ≈ 25–45 min including queue; training is the dominant cost.

### 5.3 Cloudflare Workers AI (fallback)
FLUX.2 [klein] 4B image editing with up to 4 reference selfies. Free tier
(10,000 neurons/day) ≈ 11 orders of 8/day at $0. Fast but identity drift —
prompt editing is not per-customer training, so this is a fallback, not the product.

## 6. Support & admin

- `/support`: file a ticket (email auto-filled when logged in, optional order id,
  `?order=` prefill from failed orders), see your own tickets.
- `/admin` (hardcoded admin email, checked server-side): support tickets with
  close/reopen, recent orders, generation event logs. Admin checkouts are free.

## 7. Security & privacy

- Service-role key, Stripe secret, provider tokens, webhook secrets: **server env only**
  (Render), never in the repo or frontend bundle. `.env.example` documents names only.
- Callbacks verified with shared secrets; Stripe webhook signature-verified.
- Private storage buckets + signed URLs; order UUID acts as access key; emails masked in API.
- Kaggle risk: injected kernel config (signed URLs + webhook secret) lives in a private
  kernel visible only to the account owner — rotate the secret, delete old `hpm-*` kernels,
  never make them public.
- Still TODO: photo-deletion job (e.g. delete selfies 30 days after delivery),
  refund policy, custom domain + `APP_URL`/webhook switch, Resend email delivery.

## 8. Scaling limits & failure modes

| Limit / failure | Impact | Mitigation |
|---|---|---|
| Kaggle ~30 GPU-hours/week, limited concurrency | ~40 orders/week max, orders queue | Move to Modal/paid GPU to sell; Kaggle commercial use is a grey area, no SLA |
| Kaggle kernel killed / quota exhausted | Order stuck in `generating` or `failed` | Retry button, support ticket, Cloudflare fallback on submit failure |
| Cloudflare free quota (~11 orders/day) | Fallback generation fails | Retry later; no paid fallback by design |
| Render free tier (sleep, single instance) | Cold starts; in-memory rate limits don't scale | Paid instance + Redis rate limiting when traffic justifies |
| Supabase free tier (2 projects) | Pausing one project breaks that app | Paid plan or consolidate projects |
| Provider API/version drift (e.g. diffusers) | Kernel crashes mid-order | Guard optional APIs, log stage timings, cascade + retry |
| Stripe not configured | Only admin/free orders run | Add secret + webhook, test, then go live |

## 9. Repo map

```
src/            React SPA (App.jsx, styles.css, draftStore.js, styleImages.js)
server/         Express API (index.js)
supabase/       schema.sql (tables, RLS, buckets)
kaggle_app/     Kaggle SDXL LoRA kernel + README
modal_app/      Modal SDXL LoRA app + README
docs/           This design doc + diagram
render.yaml     Render blueprint
```
