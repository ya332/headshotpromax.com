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
   `SUPABASE_SERVICE_ROLE_KEY`, `SUPABASE_ANON_KEY`, `STRIPE_SECRET_KEY`,
   `STRIPE_WEBHOOK_SECRET`, `PRICE_CENTS=2000`,
   `REPLICATE_API_TOKEN`, `REPLICATE_MODEL_VERSION`.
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

Until this is set, paid orders sit in `queued_for_generation` — safe, visible in
the `orders` table, nothing lost.

1. Create a Replicate account, copy your API token → `REPLICATE_API_TOKEN`.
2. Pick a face-preserving portrait/headshot model (e.g. a Flux-based portrait or
   face-swap/instant-ID style model) and copy its **version hash** →
   `REPLICATE_MODEL_VERSION`.
3. Check that model's input schema: `server/index.js` sends
   `{ prompt, image, num_outputs }`. Adjust the input keys in
   `triggerGeneration()` if your model names them differently
   (e.g. `input_image`, `face_image`).
4. Flow: Stripe webhook → order `paid` → prediction created → status page polls
   `GET /api/orders/:id` → on success, images are copied into the private
   `results` bucket → customer downloads via signed URLs.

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

- Order status page is reachable by order UUID link (`/?order=<id>`); add
  Supabase Auth login + email delivery (Resend) before scaling ads.
- Add a privacy policy / terms page and a photo-deletion job (e.g. delete
  selfies 30 days after delivery) — customers are uploading face photos.
- Consider emailing the gallery link from the webhook once generation finishes.
