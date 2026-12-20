# HeadshotProMax.com

Upload 6–12 selfies, pay **$20 once**, get professional AI headshots.

**Stack:** React (Vite) frontend + Express API in one repo, deployed as a single
Render web service. Supabase for Postgres + private Storage. Stripe Checkout for
payment. Replicate for AI generation (provider is abstracted in `server/index.js`).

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
   `STRIPE_WEBHOOK_SECRET`, `PRICE_CENTS=2000`, `REPLICATE_API_TOKEN`.
   (`REPLICATE_MODEL` and `PACK_SIZE` default to the values in `render.yaml`.)
4. Deploy. `GET /api/health` should report `supabase: true, stripe: true`.

## 4. Custom domain headshotpromax.com

1. Buy the domain (Cloudflare Registrar / Porkbun / Namecheap) if you haven't.
2. Render → your service → **Settings → Custom Domains → Add** `headshotpromax.com`
   and `www.headshotpromax.com`.
3. At your DNS provider, add the records Render shows (typically an `A`/`ALIAS`
   for the apex and a `CNAME` for `www`). Render issues HTTPS automatically.
4. Make sure `APP_URL=https://headshotpromax.com` and the Stripe webhook URL use
   the final domain.

## 5. AI generation (Replicate)

Model: `flux-kontext-apps/professional-headshot` (FLUX Kontext app built for
professional headshots). It takes one selfie per run
(`input_image`, `background`, `aspect_ratio`), so the server creates
`PACK_SIZE` (default 8) predictions across the customer's selfies and
background variations, starting with the background they picked.
At roughly $0.04/image that is about $0.32 of generation cost per $20 order.

1. Create a Replicate account, copy your API token -> `REPLICATE_API_TOKEN`
   in Render. That is the only generation key needed.
2. Flow: Stripe webhook -> order `paid` -> 8 predictions created -> status
   page polls `GET /api/orders/:id` -> finished images are copied into the
   private `results` bucket -> customer downloads via signed URLs.
   Partial failures still deliver the successful images.
3. Until the token is set, paid orders sit in `queued_for_generation` —
   safe, visible in the `orders` table, nothing lost.

## API

| Method | Route | Purpose |
|---|---|---|
| GET | `/api/health` | Config status (demo mode detection) |
| POST | `/api/orders` | Create order `{email, style, background, outfit}` |
| POST | `/api/orders/:id/uploads` | Multipart `selfies` (6–12 images) → private bucket |
| POST | `/api/orders/:id/checkout` | Stripe Checkout session ($20) → `{url}` |
| POST | `/api/stripe/webhook` | Marks paid, triggers generation |
| GET | `/api/orders/:id` | Status + signed result URLs when ready |

## Notes / next steps

- Order status page is reachable by order UUID link (`/?order=<id>`); the UUID
  is the access key, email is masked in the API, and uploads lock after payment.
  Add Supabase Auth login before scaling ads.
- Optional email delivery: set `RESEND_API_KEY` + `EMAIL_FROM` (verified domain
  in Resend) and the gallery link is emailed when generation finishes.
- Privacy/terms pages live at `/privacy` and `/terms`. Still add a
  photo-deletion job (e.g. delete selfies 30 days after delivery).
- Rate limiting is in-memory per IP (single instance); move to Redis if scaled.
- Stripe webhook URL must match the deployed domain: use
  `https://headshotpromax.onrender.com/api/stripe/webhook` until the custom
  domain is live, then switch both webhook and `APP_URL`.
