# HeadshotProMax.com

Upload 6–12 selfies, pay **$20 once**, get professional AI headshots.

**Stack:** React (Vite) frontend + Express API in one repo, deployed as a single
Render web service. Supabase for Postgres + private Storage. Stripe Checkout for
payment. Cloudflare Workers AI (FLUX.2 [klein] 4B) for free AI generation.

Without keys the app runs in **demo mode**: in-memory orders, simulated checkout,
orders land in `queued_for_generation`. Nothing is faked — no results appear until
a generation provider is configured.

## Local development

```bash
npm install
cp .env.example .env   # fill in keys (optional for demo mode)
npm run build
npm start              # http://localhost:3001
```

Hot-reload dev (two terminals):

```bash
npm run dev:server     # API on :3001
npm run dev            # Vite on :5173, proxies /api to :3001
```

## 1. Supabase setup

1. Create a project at supabase.com.
2. **SQL Editor → New query** → paste all of `supabase/schema.sql` → **Run**.
   This creates `orders`, `uploads`, `results`, `profiles`, RLS policies, and the
   private `selfies` + `results` storage buckets.
3. **Settings → API**: copy the project URL, `anon` key, and `service_role` key.
   The service-role key goes ONLY in server env vars — never in frontend code.
4. (Optional, for psql/migrations) **Connect → Transaction pooler** (port 6543)
   gives you `DATABASE_URL`. Use the pooler, not the direct IPv6 connection.

## 2. Stripe setup

1. Create a Stripe account; grab the **secret key** (Developers → API keys).
   Start with `sk_test_...`.
2. After deploying (step 3), add a webhook: **Developers → Webhooks → Add endpoint**
   - URL: `https://headshotpromax.com/api/stripe/webhook`
   - Event: `checkout.session.completed`
   - Copy the signing secret (`whsec_...`) into `STRIPE_WEBHOOK_SECRET`.
3. Test with card `4242 4242 4242 4242`, any future date/CVC.
4. Go live by swapping in `sk_live_...` and a live webhook secret.

## 3. Render deployment

1. Push this folder to a GitHub repo.
2. Render Dashboard → **New → Blueprint** → pick the repo (`render.yaml` is included),
   or **New → Web Service** with:
   - Build command: `npm install && npm run build`
   - Start command: `npm start`
   - Health check path: `/api/health`
3. Set environment variables (from `.env.example`):
   `APP_URL=https://headshotpromax.com`, `SUPABASE_URL`,
   `SUPABASE_SERVICE_ROLE_KEY`, `STRIPE_SECRET_KEY`,
   `STRIPE_WEBHOOK_SECRET`, `PRICE_CENTS=2000`, `CLOUDFLARE_ACCOUNT_ID`,
   `CLOUDFLARE_API_TOKEN`. (`CLOUDFLARE_MODEL` and `PACK_SIZE` default in `render.yaml`.)
4. Deploy. `GET /api/health` should report `supabase: true, stripe: true`.

## 4. Custom domain headshotpromax.com

1. Buy the domain (Cloudflare Registrar / Porkbun / Namecheap) if you haven't.
2. Render → your service → **Settings → Custom Domains → Add** `headshotpromax.com`
   and `www.headshotpromax.com`.
3. At your DNS provider, add the records Render shows (typically an `A`/`ALIAS`
   for the apex and a `CNAME` for `www`). Render issues HTTPS automatically.
4. Make sure `APP_URL=https://headshotpromax.com` and the Stripe webhook URL use
   the final domain.

## 5. AI generation (Cloudflare Workers AI, free)

Model: `@cf/black-forest-labs/flux-2-klein-4b` (FLUX.2 [klein] 4B, image
editing with identity preservation). Free tier: 10,000 neurons/day; one
1024x1280 edit with one input image costs roughly 110 neurons, so about
90 edits/day = ~11 orders of 8 headshots/day at $0. Beyond the free quota
generation fails and the customer can retry later (retry button); there is
no paid fallback provider.

1. Create a Cloudflare account. Copy the Account ID (Workers & Pages page)
   -> `CLOUDFLARE_ACCOUNT_ID` in Render.
2. My Profile -> API Tokens -> create token with Workers AI permissions
   -> `CLOUDFLARE_API_TOKEN` in Render.
3. Flow: Stripe webhook -> order `paid` -> selfies downscaled to <512px
   (model input limit, via sharp) -> 8 multipart edit calls across selfies
   and background variations -> results copied to the private `results`
   bucket -> customer downloads via signed URLs. Partial failures still
   deliver the successful images; total failure sets `failed` + retry.
4. Until both Cloudflare vars are set, paid orders sit in
   `queued_for_generation` and start automatically once configured.

## 6. AI generation (Modal LoRA, preferred when configured)

Per-customer DreamBooth LoRA training on SDXL via Modal (`modal_app/`) —
the identity-accurate path. When `MODAL_ENDPOINT_URL` +
`MODAL_WEBHOOK_SECRET` are set on Render, generation trains on a T4 GPU
(~$0.20–0.40/order; Modal Starter's $30/month free credits cover roughly
75–150 orders/month) and results return via `POST /api/modal/callback`.
Cloudflare above remains the automatic fallback. Setup: `modal_app/README.md`.
Note: Modal GPU functions require a payment method on file (even T4),
despite the $30/month Starter credits.

## 7. AI generation (Kaggle LoRA, free T4)

Same SDXL LoRA recipe on Kaggle's free T4 kernels (`kaggle_app/`), pushed
per order as a private kernel via the Kaggle API. Set `KAGGLE_USERNAME`,
`KAGGLE_KEY`, `KAGGLE_WEBHOOK_SECRET` on Render (account must be
phone-verified). Provider preference: Modal > Kaggle > Cloudflare;
submit failures cascade to the next provider. Results return via
`POST /api/kaggle/callback`. Setup, quota and secret-handling risks:
`kaggle_app/README.md`.

## API

| Method | Route | Purpose |
|---|---|---|
| GET | `/api/health` | Config status |
| GET | `/api/config` | Public frontend config (Supabase URL + anon key) |
| POST | `/api/orders` | Create order `{style, background, outfit}` (login required; account email used) |
| POST | `/api/orders/:id/uploads` | Multipart `selfies` (6–12 images) → private bucket |
| POST | `/api/orders/:id/checkout` | Stripe Checkout session ($20) → `{url}`; admin account skips Stripe (free) |
| GET | `/api/my/orders` | Logged-in user's own orders + signed result URLs |
| POST | `/api/stripe/webhook` | Marks paid, triggers generation |
| GET | `/api/orders/:id` | Status + signed result URLs when ready |
| GET | `/api/admin/logs` | Admin-only (Bearer JWT, admin email) orders + generation events |

## Admin free headshots

The admin account (hardcoded server-side) checks out free: Stripe is
skipped and generation runs at $0. Everyone else pays via Stripe.
Ordering requires login; creations are saved under My creations (`/my`).

## Auth + admin logs

Email/password sign up + login at `/login` (Supabase Auth, session persisted).
Set `SUPABASE_URL` + `SUPABASE_ANON_KEY` in Render (Supabase Settings ->
API -> anon public key). The frontend fetches them at runtime from
`/api/config`, so no rebuild is needed when they change. Ordering requires login. Supabase may require email confirmation on sign
up (Authentication -> Providers -> Email to change).

Orders created while logged in are linked to the account (`user_id`) and use
the account email. The admin account (hardcoded server-side in
`server/index.js`) can open `/admin` to see recent orders and generation
events. Events are written to `public.generation_logs` — re-run
`supabase/schema.sql` in the SQL Editor to create that table; until then log
writes are best-effort and the admin page falls back to in-memory events.

## Notes / next steps

- Order status page is reachable by order UUID link (`/?order=<id>`); the UUID
  is the access key, email is masked in the API, and uploads lock after payment.
- Optional email delivery: set `RESEND_API_KEY` + `EMAIL_FROM` (verified domain
  in Resend) and the gallery link is emailed when generation finishes.
- Privacy/terms pages live at `/privacy` and `/terms`. Still add a
  photo-deletion job (e.g. delete selfies 30 days after delivery).
- Rate limiting is in-memory per IP (single instance); move to Redis if scaled.
- Stripe webhook URL must match the deployed domain: use
  `https://headshotpromax.onrender.com/api/stripe/webhook` until the custom
  domain is live, then switch both webhook and `APP_URL`.
