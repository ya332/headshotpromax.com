# Kaggle GPU LoRA pipeline (free T4)

Parallel to `modal_app/` (Modal stays preferred when configured; Kaggle is
next; Cloudflare FLUX is the fallback). Per order the Render server pushes
`kernel.py` as a **private** Kaggle script kernel (`NvidiaTeslaT4`,
internet on) with the order config injected, the kernel trains an SDXL
DreamBooth LoRA on the customer's selfies, generates 8 headshots, POSTs
them to `/api/kaggle/callback`, and deletes selfies + LoRA.

## Setup (one time)

1. Kaggle account → **phone-verify** it (Settings → Phone Verification).
   GPU + internet in kernels require a verified account.
2. Kaggle → Settings → API → **Create New Token**. That downloads
   `kaggle.json` with `username` + `key`.
3. Render env vars (service `headshotpromax` → Environment):
   - `KAGGLE_USERNAME` = username from kaggle.json
   - `KAGGLE_KEY` = key from kaggle.json
   - `KAGGLE_WEBHOOK_SECRET` = a long random string (shared with the
     kernel via injected config; falls back to `MODAL_WEBHOOK_SECRET`
     if unset, but set a separate one)
   - `APP_URL` must be the public Render URL (callback target).
4. Restart/redeploy. `GET /api/health` should show
   `kaggleConfigured: true`, `generationProvider: "kaggle"`
   (unless Modal is also configured — Modal wins).

## Limits / risks

- Free quota ~30 GPU-hours/week, T4 x2 (we use 1), resets weekly.
  One order ≈ 25–45 min incl. queue. SDXL weights are cached by
  attaching Kaggle models at push time (`modelDataSources`:
  `stabilityai/stable-diffusion-xl/pytorch/base-1-0/1` +
  `kawchar85/sdxl-vae-fp16-fix/pytorch/default/1`, override via
  `KAGGLE_MODEL_SOURCES`, `"none"` disables; `KAGGLE_SDXL_DATASET`
  attaches a dataset instead/additionally). They mount read-only under
  `/kaggle/input`; the kernel discovers them by structure
  (`model_index.json` + `unet/`, fp16-fix VAE config) and falls back
  to Hugging Face download if absent — no private dataset upload
  needed. ~40+ orders/week max, and
  concurrent sessions are limited — orders queue on Kaggle.
- **Secrets in kernel source:** injected config contains 2h signed selfie
  URLs + the webhook secret, in a private kernel visible only to the
  account owner. Rotate `KAGGLE_WEBHOOK_SECRET` periodically, delete old
  `hpm-*` private kernels, never make them public.
- Kaggle is a competition/notebook platform, not a production inference
  cloud: commercial-use terms are grey, kernels can be throttled/killed,
  and there is no SLA. Good for testing identity quality free; move to
  Modal (card on file, $30/mo credits) or another paid GPU to sell.
- If the Kaggle push fails, the server falls back to Cloudflare
  automatically (same as Modal submit failure).
