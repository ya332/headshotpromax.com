"""
HeadshotProMax — Modal LoRA pipeline (DreamBooth-style, per customer).

Flow:
  Render server POSTs to the `submit` web endpoint with short-lived signed
  selfie URLs + a callback URL. We spawn the GPU job and return immediately.
  The GPU job (T4, 16 GB — no payment method needed) trains a small LoRA on the customer's selfies
  (~900 steps, SDXL base), generates the headshot pack, POSTs the images
  (base64 JPEG) to the Render callback, then deletes all training data.
  The LoRA itself is never persisted — it lives in the container tmp dir
  and dies with the container.

Base model: stabilityai/stable-diffusion-xl-base-1.0
License: CreativeML Open RAIL++-M — commercial use allowed, use-based
restrictions (Attachment A) must be passed on to users in the site terms.

Deploy: see modal_app/README.md
"""

import base64
import io
import os
import re
import shutil
import tempfile
import time

import modal

APP_NAME = "headshotpromax"
BASE_MODEL = os.environ.get("BASE_MODEL", "stabilityai/stable-diffusion-xl-base-1.0")
TRIGGER = "sks"  # rare token bound to the customer's face during training
TRAIN_STEPS = int(os.environ.get("TRAIN_STEPS", "900"))
LORA_RANK = 16
RESOLUTION = 768  # training res; 1024 OOMs SDXL LoRA on a 16 GB T4

app = modal.App(APP_NAME)

# Cache the ~7 GB SDXL weights across containers so only the first
# order pays the download time.
hf_cache = modal.Volume.from_name("headshotpromax-hf-cache", create_if_missing=True)

image = (
    modal.Image.debian_slim(python_version="3.11")
    .pip_install(
        "torch==2.5.1",
        "diffusers==0.32.2",
        "transformers==4.47.1",
        "peft==0.14.0",
        "accelerate==1.2.1",
        "safetensors==0.4.5",
        "Pillow==11.0.0",
        "numpy==1.26.4",
        "requests==2.32.3",
        "fastapi[standard]==0.115.6",
    )
    .env({"HF_HOME": "/cache/huggingface", "TOKENIZERS_PARALLELISM": "false",
          "PYTORCH_CUDA_ALLOC_CONF": "expandable_segments:True"})
)

# Shared secret with the Render server (header X-Webhook-Secret both ways).
# Create once:  modal secret create headshotpromax WEBHOOK_SECRET=<random>
secret = modal.Secret.from_name("headshotpromax")

BG_PROMPT = {
    "studio gray": "seamless studio gray backdrop",
    "soft white": "bright soft white studio backdrop",
    "office blur": "modern office, softly blurred background",
    "outdoor city": "outdoor city street, softly blurred background",
    "warm beige": "warm beige studio backdrop",
}
STYLE_PROMPT = {
    "corporate": "corporate professional headshot",
    "creative": "creative professional portrait",
    "linkedin": "LinkedIn profile headshot",
    "executive": "executive portrait, confident",
}
NEGATIVE = (
    "deformed, distorted face, extra fingers, blurry, low quality, "
    "cartoon, illustration, painting, watermark, text, duplicate person, "
    "different person, ugly, disfigured"
)

# Presentation is user-selected per order (man/woman/non-binary), never
# assumed. Missing/invalid (legacy) -> neutral person. A bare "sks person"
# caption/prompt let SDXL's headshot prior drift gender (2026-12-24).
def _subject_for(presentation):
    return {"man": "man", "woman": "woman"}.get(presentation, "person")

def _negative_for(presentation):
    if presentation == "man":
        return ", woman, female, feminine, different gender presentation"
    if presentation == "woman":
        return ", man, male, masculine, different gender presentation"
    return ", different gender presentation"



ADAPTER_NAME = "hpm"
LORA_WEIGHT_NAME = "pytorch_lora_weights.safetensors"

def _normalize_lora_keys(state_dict):
    """Strip pipeline/peft wrapper prefixes from saved LoRA keys.

    Root cause 2026-12-24 (orders 76bae342, 1d2a6ad1): unet.save_lora_adapter
    writes keys like "down_blocks...to_q.lora_A.weight" (NO "unet." prefix),
    but pipe.load_lora_weights() filters for prefix "unet." in
    unet.load_lora_adapter(prefix="unet"), so every key was dropped and it
    silently loaded zero adapters (present=set()). Fix: load at UNet level
    with prefix=None and normalized keys; never trust pipeline prefix filter.
    """
    out = {}
    for k, v in state_dict.items():
        nk = k
        for p in ("unet.", "transformer.", "base_model.model.", "base_model."):
            if nk.startswith(p):
                nk = nk[len(p):]
        # peft in-model keys carry adapter name: lora_A.<name>.weight -> lora_A.weight
        nk = re.sub(r"\.(lora_[AB])\.[^.]+\.weight$", r".\1.weight", nk)
        nk = re.sub(r"\.(lora_[AB])\.[^.]+\.bias$", r".\1.bias", nk)
        out[nk] = v
    return out

def _verify_saved_lora(lora_dir, unet=None):
    """Fail fast right after training: file exists, keys sane, modules match."""
    files = []
    for root, _dirs, names in os.walk(lora_dir):
        for n in names:
            p = os.path.join(root, n)
            files.append((os.path.relpath(p, lora_dir), os.path.getsize(p)))
    print(f"[lora] saved files={files}", flush=True)
    path = os.path.join(lora_dir, LORA_WEIGHT_NAME)
    if not os.path.isfile(path) or os.path.getsize(path) == 0:
        raise RuntimeError(f"LoRA weight file missing/empty: {path} files={files}")
    from safetensors.torch import load_file
    sd = _normalize_lora_keys(load_file(path))
    if not sd or not all("lora_" in k for k in sd):
        raise RuntimeError(f"LoRA file has bad keys n={len(sd)} sample={list(sd)[:3]}")
    print(f"[lora] keys={len(sd)} sample={list(sd)[:2]}", flush=True)
    if unet is not None:
        modules = dict(unet.named_modules())
        missing = [k for k in sd
                   if re.sub(r"\.lora_[AB]\.(weight|bias)$", "", k) not in modules]
        if missing:
            raise RuntimeError(f"LoRA keys do not match UNet modules: {missing[:3]}")
        print(f"[lora] all {len(sd)} keys match UNet modules", flush=True)
    return sd

def _load_lora_into_pipe(pipe, lora_dir):
    """Load LoRA at UNet level (prefix=None), assert present, set weight 1.0."""
    sd = _verify_saved_lora(lora_dir, unet=pipe.unet)
    errors = []
    try:
        pipe.unet.load_lora_adapter(sd, prefix=None, adapter_name=ADAPTER_NAME)
    except Exception as e:  # noqa: BLE001
        errors.append(f"unet.load_lora_adapter: {e}")
        # Fallback: pipeline loader, keys explicitly unet.-prefixed.
        pipe.load_lora_weights({f"unet.{k}": v for k, v in sd.items()},
                               adapter_name=ADAPTER_NAME)
    present = set(getattr(pipe.unet, "peft_config", {}) or {})
    try:
        listed = set(pipe.get_list_adapters().get("unet", []))
    except Exception:
        listed = set()
    print(f"[generate] adapters present={present} listed={listed} errors={errors}", flush=True)
    if ADAPTER_NAME not in present and ADAPTER_NAME not in listed:
        raise RuntimeError(
            f"LoRA adapter '{ADAPTER_NAME}' did not load present={present} listed={listed} errors={errors}")
    if hasattr(pipe, "set_adapters"):
        pipe.set_adapters([ADAPTER_NAME], adapter_weights=[1.0])
    elif hasattr(pipe.unet, "set_adapters"):
        pipe.unet.set_adapters([ADAPTER_NAME], weights=[1.0])
    return ADAPTER_NAME


def _check_secret(header_value: str | None) -> bool:
    expected = os.environ.get("WEBHOOK_SECRET", "")
    return bool(expected) and header_value == expected


@app.function(image=image, secrets=[secret], timeout=120)
@modal.fastapi_endpoint(method="POST", label="submit")
def submit(payload: dict, x_webhook_secret: str | None = None):
    """Accept an order, spawn the GPU job, return at once (202-style body)."""
    from fastapi import HTTPException

    if not _check_secret(x_webhook_secret):
        raise HTTPException(status_code=401, detail="bad secret")
    order_id = payload.get("order_id")
    selfie_urls = payload.get("selfie_urls") or []
    callback_url = payload.get("callback_url")
    if not order_id or len(selfie_urls) < 3 or not callback_url:
        raise HTTPException(status_code=400, detail="order_id, >=3 selfie_urls, callback_url required")
    # Modal pipeline is LoRA-only; face_tower runs on Kaggle/Cloudflare.
    # Never silently run LoRA for a face_tower order.
    if payload.get("generation_mode") not in (None, "lora"):
        raise HTTPException(status_code=400, detail="face_tower not supported on Modal")
    call = train_and_generate.spawn(
        order_id=order_id,
        selfie_urls=selfie_urls[:12],
        style=payload.get("style", "corporate"),
        background=payload.get("background", "studio gray"),
        outfit=payload.get("outfit", "business suit"),
        presentation=payload.get("presentation"),
        pack_size=max(1, min(12, int(payload.get("pack_size", 8)))),
        callback_url=callback_url,
    )
    return {"accepted": True, "job_id": call.object_id, "order_id": order_id}


def _download_selfies(urls, dest_dir):
    import requests
    from PIL import Image, ImageOps

    paths = []
    for i, url in enumerate(urls):
        r = requests.get(url, timeout=60)
        r.raise_for_status()
        img = Image.open(io.BytesIO(r.content))
        img = ImageOps.exif_transpose(img).convert("RGB")
        # Center-crop square, resize to training resolution.
        w, h = img.size
        side = min(w, h)
        img = img.crop(((w - side) // 2, (h - side) // 2, (w + side) // 2, (h + side) // 2))
        img = img.resize((RESOLUTION, RESOLUTION), Image.LANCZOS)
        p = os.path.join(dest_dir, f"selfie-{i}.jpg")
        img.save(p, "JPEG", quality=92)
        paths.append(p)
    return paths


def _train_lora(selfie_paths, out_dir, presentation=None):
    """DreamBooth LoRA on SDXL UNet. Latents + text embeddings are cached
    up front, so each step is just UNet forward/backward (batch 1,
    gradient checkpointing) — fits a 16 GB T4."""
    import torch
    import torch.nn.functional as F
    from diffusers import AutoencoderKL, DDPMScheduler, StableDiffusionXLPipeline
    from peft import LoraConfig
    from PIL import Image

    device = "cuda"
    dtype = torch.float16  # T4 (Turing) has no bf16; fp16 only
    # Stock SDXL VAE overflows in fp16 (NaN latents / black images);
    # the fp16-fix VAE is the standard drop-in replacement.
    vae = AutoencoderKL.from_pretrained(
        "madebyollin/sdxl-vae-fp16-fix", torch_dtype=dtype
    )
    pipe = StableDiffusionXLPipeline.from_pretrained(
        BASE_MODEL, vae=vae, torch_dtype=dtype, variant="fp16", use_safetensors=True
    )
    vae, text_encoder, text_encoder_2 = pipe.vae, pipe.text_encoder, pipe.text_encoder_2
    tokenizer, tokenizer_2, unet = pipe.tokenizer, pipe.tokenizer_2, pipe.unet
    del pipe
    for m in (vae, text_encoder, text_encoder_2):
        m.to(device, dtype=dtype).eval()
        m.requires_grad_(False)

    prompt = f"a photo of {TRIGGER} {_subject_for(presentation)}"
    with torch.no_grad():
        latents = []
        for p in selfie_paths:
            px = torch.from_numpy(
                __import__("numpy").array(Image.open(p), dtype="float32") / 127.5 - 1.0
            ).permute(2, 0, 1).unsqueeze(0).to(device, dtype=dtype)
            latents.append(vae.encode(px).latent_dist.sample() * vae.config.scaling_factor)
        latents = torch.cat(latents)

        def encode(text, tok, enc):
            ids = tok(text, padding="max_length", max_length=tok.model_max_length,
                      truncation=True, return_tensors="pt").input_ids.to(device)
            out = enc(ids, output_hidden_states=True)
            return out.hidden_states[-2], out[0]  # penultimate hidden, pooled (enc2)

        emb1, _ = encode(prompt, tokenizer, text_encoder)
        emb2, pooled = encode(prompt, tokenizer_2, text_encoder_2)
        prompt_embeds = torch.cat([emb1, emb2], dim=-1)
    del vae, text_encoder, text_encoder_2
    torch.cuda.empty_cache()

    unet.to(device, dtype=dtype)
    unet.requires_grad_(False)
    _cfg = LoraConfig(r=LORA_RANK, lora_alpha=LORA_RANK,
                      init_lora_weights="gaussian",
                      target_modules=["to_k", "to_q", "to_v", "to_out.0"])
    try:
        unet.add_adapter(_cfg, adapter_name=ADAPTER_NAME)
    except TypeError:
        unet.add_adapter(_cfg)
    _train_adapter = ADAPTER_NAME if ADAPTER_NAME in getattr(unet, "peft_config", {}) else "default"
    unet.enable_gradient_checkpointing()
    params = [p for p in unet.parameters() if p.requires_grad]
    opt = torch.optim.AdamW(params, lr=1e-4, betas=(0.9, 0.999), weight_decay=1e-2)
    scheduler = DDPMScheduler.from_pretrained(BASE_MODEL, subfolder="scheduler")
    time_ids = torch.tensor([[RESOLUTION, RESOLUTION, 0, 0, RESOLUTION, RESOLUTION]],
                             device=device, dtype=dtype)
    n = latents.shape[0]
    unet.train()
    for step in range(TRAIN_STEPS):
        idx = torch.randint(0, n, (1,), device=device)
        clean = latents[idx]
        noise = torch.randn_like(clean)
        t = torch.randint(0, scheduler.config.num_train_timesteps, (1,), device=device).long()
        noisy = scheduler.add_noise(clean.float(), noise.float(), t).to(dtype)
        pred = unet(noisy, t, prompt_embeds,
                    added_cond_kwargs={"text_embeds": pooled, "time_ids": time_ids}).sample
        loss = F.mse_loss(pred.float(), noise.float())
        loss.backward()
        torch.nn.utils.clip_grad_norm_(params, 1.0)
        opt.step()
        opt.zero_grad(set_to_none=True)
        if step % 100 == 0:
            print(f"[train] step {step}/{TRAIN_STEPS} loss {loss.item():.4f}", flush=True)
    try:
        unet.save_lora_adapter(out_dir, adapter_name=_train_adapter,
                               weight_name=LORA_WEIGHT_NAME)
    except TypeError:
        unet.save_lora_adapter(out_dir, adapter_name=_train_adapter)
    _verify_saved_lora(out_dir, unet=unet)
    del unet, opt
    torch.cuda.empty_cache()
    print("[train] done", flush=True)


def _generate(lora_dir, style, background, outfit, pack_size, presentation=None):
    import torch
    from diffusers import AutoencoderKL, StableDiffusionXLPipeline

    vae = AutoencoderKL.from_pretrained(
        "madebyollin/sdxl-vae-fp16-fix", torch_dtype=torch.float16
    )
    pipe = StableDiffusionXLPipeline.from_pretrained(
        BASE_MODEL, vae=vae, torch_dtype=torch.float16, variant="fp16",
        use_safetensors=True,
    ).to("cuda")
    # VAE tiling moved pipe.enable_vae_tiling -> pipe.vae.enable_tiling
    # in newer diffusers; optional optimization, never crash on it.
    for _fn in (getattr(pipe, "enable_vae_tiling", None),
                getattr(getattr(pipe, "vae", None), "enable_tiling", None)):
        if _fn:
            try:
                _fn()
            except Exception:
                pass
            break
    _load_lora_into_pipe(pipe, lora_dir)
    backgrounds = [background] + [b for b in BG_PROMPT if b != background]
    images_b64 = []
    for i in range(pack_size):
        bg = BG_PROMPT[backgrounds[i % len(backgrounds)]]
        prompt = (
            f"{STYLE_PROMPT.get(style, STYLE_PROMPT['corporate'])} of {TRIGGER} {_subject_for(presentation)}, "
            f"the same {_subject_for(presentation)}, same gender presentation, "
            f"wearing a {outfit}, {bg}, head and shoulders, looking at camera, "
            "natural expression, soft studio lighting, photorealistic, "
            "natural skin texture, sharp focus, 85mm portrait lens"
        )
        img = pipe(prompt, negative_prompt=NEGATIVE + _negative_for(presentation), width=768, height=1024,
                   num_inference_steps=30, guidance_scale=6.0,
                   generator=torch.Generator("cuda").manual_seed(1000 + i)).images[0]
        buf = io.BytesIO()
        img.save(buf, "JPEG", quality=92)
        images_b64.append(base64.b64encode(buf.getvalue()).decode())
        print(f"[generate] {i + 1}/{pack_size}", flush=True)
    return images_b64


def _callback(callback_url, payload):
    import requests

    for attempt in range(3):
        try:
            r = requests.post(
                callback_url, json=payload, timeout=120,
                headers={"X-Webhook-Secret": os.environ.get("WEBHOOK_SECRET", "")},
            )
            if r.ok:
                return True
            print(f"[callback] attempt {attempt} -> {r.status_code} {r.text[:200]}", flush=True)
        except Exception as e:  # noqa: BLE001
            print(f"[callback] attempt {attempt} failed: {e}", flush=True)
        time.sleep(10 * (attempt + 1))
    return False


@app.function(
    image=image,
    gpu="T4",  # 16 GB; L4 requires a payment method on Modal, T4 does not
    secrets=[secret],
    volumes={"/cache": hf_cache},
    timeout=3600,
    scaledown_window=60,
)
def train_and_generate(order_id, selfie_urls, style, background, outfit, pack_size, callback_url, presentation=None, generation_mode="lora"):
    work = tempfile.mkdtemp(prefix=f"hpm-{order_id}-")
    started = time.time()
    try:
        selfie_paths = _download_selfies(selfie_urls, work)
        print(f"[job] order={order_id} selfies={len(selfie_paths)}", flush=True)
        lora_dir = os.path.join(work, "lora")
        _train_lora(selfie_paths, lora_dir, presentation)
        images = _generate(lora_dir, style, background, outfit, pack_size, presentation)
        ok = _callback(callback_url, {
            "order_id": order_id, "status": "ready", "images_b64": images,
            "provider": "modal", "elapsed_seconds": round(time.time() - started),
        })
        print(f"[job] order={order_id} ready, callback_ok={ok}", flush=True)
        return {"order_id": order_id, "images": len(images), "callback_ok": ok}
    except Exception as e:  # noqa: BLE001
        print(f"[job] order={order_id} FAILED: {e}", flush=True)
        _callback(callback_url, {
            "order_id": order_id, "status": "failed",
            "error": str(e)[:500], "provider": "modal",
        })
        raise
    finally:
        # Training selfies + LoRA never outlive the job.
        shutil.rmtree(work, ignore_errors=True)
        hf_cache.commit()
