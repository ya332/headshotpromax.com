# HeadshotProMax — Modal LoRA pipeline

Per-customer DreamBooth-style LoRA training on SDXL, the same approach
HeadshotPro uses: train a small adapter on the customer's selfies
(~900 steps), generate 8 headshots, delete the selfies + LoRA.
This is what makes the face actually match; prompt-only editing
(Cloudflare FLUX klein fallback) drifts.

- GPU: **L4 (24 GB)** — cheapest Modal GPU that fits SDXL LoRA training.
  ~$0.74/GPU-hour (Modal rate card, Dec 2026) + small CPU/memory.
- Estimated runtime per order: ~12–25 min (train ~10–18 min at 900 steps
  with cached latents, generate 8 × 30 steps ~2–4 min, plus cold start).
- Estimated cost per order: **~$0.20–0.40**. Modal Starter includes
  **$30/month free credits** → roughly **75–150 orders/month free**,
  then ~$0.20–0.40/order against the $20 price.
- Base model: `stabilityai/stable-diffusion-xl-base-1.0`,
  CreativeML Open RAIL++-M license — commercial use allowed; the
  Attachment A use restrictions must be passed on to users in the
  site terms. Do not swap in SDXL-Turbo (non-commercial license).
- SDXL weights are cached in the `headshotpromax-hf-cache` Modal Volume,
  so only the first order downloads ~7 GB.

## One-time setup

```sh
pip install modal
modal setup            # browser auth; creates your Modal token
```

Pick a long random shared secret (used both directions between Render
and Modal), then store it in Modal:

```sh
modal secret create headshotpromax WEBHOOK_SECRET=<long-random-string>
```

Deploy:

```sh
cd modal_app
modal deploy app.py
```

`modal deploy` prints the web endpoint URL for `submit`
(looks like `https://<workspace>--headshotpromax-submit.modal.run`).

## Render env vars

Set on the `headshotpromax` Render service, then redeploy/restart:

| Var | Value |
|---|---|
| `MODAL_ENDPOINT_URL` | the `submit` endpoint URL printed by `modal deploy` |
| `MODAL_WEBHOOK_SECRET` | same random string as in the Modal secret above |
| `MODAL_TOKEN_ID` / `MODAL_TOKEN_SECRET` | optional — only if you enable Modal proxy auth on the endpoint |

With both required vars set, generation uses Modal; the order stays
`generating` until Modal POSTs results to `APP_URL/api/modal/callback`
(secret-verified). If the Modal submit call itself fails, the server
falls back to Cloudflare automatically. With the vars unset, nothing
changes — Cloudflare free generation keeps working.

`APP_URL` must be the public Render URL so Modal can reach the callback.

## Tuning

- `TRAIN_STEPS` (Modal env / app.py default 900): more steps = stronger
  identity, more cost. 700–1200 is the sane range for 3–12 selfies.
  More/better selfies (10–15, varied angles) help more than steps.
- LoRA rank 16, lr 1e-4, adapter weight 0.9 at generation.

## Privacy

Selfies are fetched via 2-hour signed Supabase URLs, trained on in the
container's tmp dir, and deleted in a `finally` block. The LoRA is
never persisted. Only the generated headshots leave Modal (base64 in
the callback to our own server).
