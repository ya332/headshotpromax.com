"""
HeadshotProMax — Kaggle GPU LoRA kernel (free T4, per customer).

Pushed per order by the Render server as a PRIVATE Kaggle script kernel
(machine_shape NvidiaTeslaT4, internet on). The server injects the order
config by replacing the ORDER_CONFIG placeholder line below; for manual
runs set env HPM_ORDER_CONFIG to a JSON string instead.

Config: {order_id, selfie_urls (signed, 2h), style, background, outfit, presentation,
pack_size, callback_url, webhook_secret}

SECURITY: the injected config (signed selfie URLs + webhook secret) lives
in this private kernel's source, visible only to the Kaggle account owner.
Signed URLs expire in 2h. Rotate KAGGLE_WEBHOOK_SECRET periodically and
delete old private kernels; never make these kernels public.

Trains SDXL DreamBooth LoRA (fp16, 768, fp16-fix VAE — same recipe as
modal_app/), generates the pack, POSTs base64 JPEGs to the callback,
then deletes selfies + LoRA. Nothing is written to /kaggle/working
except a status txt (no images, no selfies in kernel output).
"""

import base64
import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time

ORDER_CONFIG = None  # __ORDER_CONFIG_PLACEHOLDER__

BASE_MODEL = "stabilityai/stable-diffusion-xl-base-1.0"
VAE_MODEL = "madebyollin/sdxl-vae-fp16-fix"
# Attached Kaggle model sources (server: KAGGLE_MODEL_SOURCES) mount the
# weights read-only under /kaggle/input, so no ~6.5GB HF download per
# order. Layout varies by Kaggle version (official usage shows
# /kaggle/input/stable-diffusion-xl/pytorch/base-1-0/1, newer mounts use
# /kaggle/input/models/<owner>/<model>/<framework>/<instance>/<version>),
# so discover by structure, never hardcode. HF ids remain the fallback.
KAGGLE_INPUT_ROOT = os.environ.get("HPM_KAGGLE_INPUT_ROOT", "/kaggle/input")
TRIGGER = "sks"
# Presentation is user-selected per order (man/woman/non-binary), never
# hardcoded or assumed. Missing/invalid (legacy/manual) -> neutral person.
# Diagnosis 2026-12-24: training caption + generation prompt said only
# "sks person" with no gender anchor and no opposite-gender negative, so
# SDXL's prior for corporate/linkedin headshots drifted female for a man.
def subject_for(presentation):
    return {"man": "man", "woman": "woman"}.get(presentation, "person")

def negative_for(presentation):
    if presentation == "man":
        return ", woman, female, feminine, different gender presentation"
    if presentation == "woman":
        return ", man, male, masculine, different gender presentation"
    return ", different gender presentation"
TRAIN_STEPS = 550  # batch 2 => 1100 samples seen (was 900x1)
TRAIN_BATCH = 2
GEN_STEPS = 25  # was 30; SDXL quality plateau, -17% gen time
LORA_RANK = 16
RESOLUTION = 768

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


def load_config():
    if ORDER_CONFIG:
        return ORDER_CONFIG
    raw = os.environ.get("HPM_ORDER_CONFIG")
    if raw:
        return json.loads(raw)
    raise RuntimeError("No order config injected (placeholder not replaced, no HPM_ORDER_CONFIG env).")


def ensure_deps():
    """Fast path: use Kaggle's preinstalled stack, pip only what's missing.

    Kaggle kernels are ephemeral (fresh VM per order, nothing persists
    except datasets), so any pip install repeats every run. Kaggle's
    python-gpu image already ships torch/diffusers/transformers/peft/
    accelerate, so normally this does zero installs.

    One gotcha: Kaggle ships torchao 0.10.0, which peft rejects at
    import ("only versions above 0.16.0 are supported"). torchao is
    not needed for fp16 LoRA training and upgrading it is a heavy
    download with torch-mismatch risk, so uninstall it (seconds, no
    download) only when present and incompatible.
    """
    import importlib.metadata as md
    import importlib.util

    try:
        torchao_v = md.version("torchao")
    except md.PackageNotFoundError:
        torchao_v = None
    if torchao_v and tuple(int(x) for x in torchao_v.split(".")[:2]) < (0, 16):
        print(f"[deps] removing incompatible torchao {torchao_v}", flush=True)
        subprocess.run([sys.executable, "-m", "pip", "uninstall", "-y", "-q",
                        "torchao"], check=False)

    # Install only individually-missing packages, never the whole stack.
    pinned = {"diffusers": "diffusers==0.32.2", "peft": "peft==0.14.0",
              "accelerate": "accelerate==1.2.1",
              "transformers": "transformers==4.47.1",
              "safetensors": "safetensors==0.4.5"}
    missing = [pkg for mod, pkg in pinned.items()
               if importlib.util.find_spec(mod) is None]
    if missing:
        print(f"[deps] installing missing only: {missing}", flush=True)
        subprocess.check_call([sys.executable, "-m", "pip", "install", "-q",
                               "--no-cache-dir", *missing])

    import accelerate, diffusers, peft, torch, transformers  # noqa: F401
    print(f"[deps] torch={torch.__version__} diffusers={diffusers.__version__} "
          f"peft={peft.__version__} transformers={transformers.__version__} "
          f"accelerate={accelerate.__version__} pip_installs={len(missing)}",
          flush=True)


def _walk_input(max_depth=8):
    """Yield dirs under the Kaggle input mount, pruning deep trees."""
    if not os.path.isdir(KAGGLE_INPUT_ROOT):
        return
    root_depth = KAGGLE_INPUT_ROOT.rstrip("/").count("/")
    for dirpath, dirnames, _ in os.walk(KAGGLE_INPUT_ROOT):
        if dirpath.count("/") - root_depth >= max_depth:
            dirnames[:] = []
        yield dirpath


def find_local_sdxl():
    """Local SDXL base dir (model_index.json + unet/) or None."""
    for d in _walk_input():
        if (os.path.isfile(os.path.join(d, "model_index.json"))
                and os.path.isdir(os.path.join(d, "unet"))
                and os.path.isdir(os.path.join(d, "text_encoder_2"))):
            return d
    return None


def find_local_vae():
    """Local fp16-fix VAE dir (AutoencoderKL config + weights) or None.

    Prefer paths mentioning vae-fp16; never return the SDXL base's own
    vae/ subfolder (that is the stock VAE with fp16 NaN issues).
    """
    candidates = []
    for d in _walk_input():
        cfg = os.path.join(d, "config.json")
        if not os.path.isfile(cfg):
            continue
        try:
            with open(cfg) as f:
                if json.load(f).get("_class_name") != "AutoencoderKL":
                    continue
        except Exception:  # noqa: BLE001
            continue
        if not any(fn.endswith(".safetensors") for fn in os.listdir(d)):
            continue
        if os.path.basename(os.path.dirname(d)) == "stable-diffusion-xl" \
                or os.path.isfile(os.path.join(os.path.dirname(d), "model_index.json")):
            continue  # stock VAE inside the SDXL base tree
        score = 2 if "vae-fp16" in d else 1 if "vae" in d else 0
        candidates.append((score, d))
    return max(candidates)[1] if candidates else None


def resolve_weights():
    """(base_source, vae_source, local_kwargs) — attached cache or HF."""
    base = find_local_sdxl()
    vae = find_local_vae()
    print(f"[weights] base={'local ' + base if base else 'HF ' + BASE_MODEL} "
          f"vae={'local ' + vae if vae else 'HF ' + VAE_MODEL}", flush=True)
    return base or BASE_MODEL, vae or VAE_MODEL


def download_selfies(urls, dest_dir):
    import requests
    from PIL import Image, ImageOps

    paths = []
    for i, url in enumerate(urls):
        r = requests.get(url, timeout=60)
        r.raise_for_status()
        img = Image.open(io.BytesIO(r.content))
        img = ImageOps.exif_transpose(img).convert("RGB")
        w, h = img.size
        side = min(w, h)
        img = img.crop(((w - side) // 2, (h - side) // 2, (w + side) // 2, (h + side) // 2))
        img = img.resize((RESOLUTION, RESOLUTION), Image.LANCZOS)
        p = os.path.join(dest_dir, f"selfie-{i}.jpg")
        img.save(p, "JPEG", quality=92)
        paths.append(p)
    return paths


def train_lora(selfie_paths, out_dir, presentation=None):
    import numpy as np
    import torch
    import torch.nn.functional as F
    from diffusers import AutoencoderKL, DDPMScheduler, StableDiffusionXLPipeline
    from peft import LoraConfig
    from PIL import Image

    print(f"[gpu] {torch.cuda.get_device_name(0)} x{torch.cuda.device_count()}", flush=True)
    device, dtype = "cuda", torch.float16  # T4: no bf16
    base_src, vae_src = resolve_weights()
    vae = AutoencoderKL.from_pretrained(vae_src, torch_dtype=dtype)
    pipe = StableDiffusionXLPipeline.from_pretrained(
        base_src, vae=vae, torch_dtype=dtype, variant="fp16", use_safetensors=True)
    vae, text_encoder, text_encoder_2 = pipe.vae, pipe.text_encoder, pipe.text_encoder_2
    tokenizer, tokenizer_2, unet = pipe.tokenizer, pipe.tokenizer_2, pipe.unet
    del pipe
    for m in (vae, text_encoder, text_encoder_2):
        m.to(device).to(dtype).eval()  # cast on GPU; CPU cast took ~4min
        m.requires_grad_(False)
    subject = subject_for(presentation)
    prompt = f"a photo of {TRIGGER} {subject}"
    print(f"[identity] presentation={presentation or 'unspecified'} caption={prompt!r}", flush=True)
    with torch.no_grad():
        latents = []
        for p in selfie_paths:
            px = torch.from_numpy(np.array(Image.open(p), dtype="float32") / 127.5 - 1.0)
            px = px.permute(2, 0, 1).unsqueeze(0).to(device, dtype=dtype)
            latents.append(vae.encode(px).latent_dist.sample() * vae.config.scaling_factor)
        latents = torch.cat(latents)

        def encode(text, tok, enc):
            ids = tok(text, padding="max_length", max_length=tok.model_max_length,
                      truncation=True, return_tensors="pt").input_ids.to(device)
            out = enc(ids, output_hidden_states=True)
            return out.hidden_states[-2], out[0]

        emb1, _ = encode(prompt, tokenizer, text_encoder)
        emb2, pooled = encode(prompt, tokenizer_2, text_encoder_2)
        prompt_embeds = torch.cat([emb1, emb2], dim=-1)
    del vae, text_encoder, text_encoder_2
    torch.cuda.empty_cache()

    unet.to(device).to(torch.float32)  # fp32 master weights; pure fp16 training NaNs
    unet.requires_grad_(False)
    unet.add_adapter(LoraConfig(r=LORA_RANK, lora_alpha=LORA_RANK,
                                init_lora_weights="gaussian",
                                target_modules=["to_k", "to_q", "to_v", "to_out.0"]))
    try:
        unet.enable_gradient_checkpointing()
    except Exception as e:  # noqa: BLE001 - optional memory optimization
        print(f"[train] gradient_checkpointing skipped ({e})", flush=True)
    params = [p for p in unet.parameters() if p.requires_grad]
    opt = torch.optim.AdamW(params, lr=1.5e-4,  # scaled for batch 2 / fewer steps
                              betas=(0.9, 0.999), weight_decay=1e-2)
    scheduler = DDPMScheduler.from_pretrained(base_src, subfolder="scheduler")
    time_ids = torch.tensor([[RESOLUTION, RESOLUTION, 0, 0, RESOLUTION, RESOLUTION]],
                            device=device, dtype=dtype)
    n = latents.shape[0]
    unet.train()
    embeds_b = prompt_embeds.repeat(TRAIN_BATCH, 1, 1)
    pooled_b = pooled.repeat(TRAIN_BATCH, 1)
    time_ids_b = time_ids.repeat(TRAIN_BATCH, 1)
    t0 = time.time()
    for step in range(TRAIN_STEPS):
        clean = latents[torch.randint(0, n, (TRAIN_BATCH,), device=device)]
        noise = torch.randn_like(clean)
        t = torch.randint(0, scheduler.config.num_train_timesteps, (TRAIN_BATCH,), device=device).long()
        noisy = scheduler.add_noise(clean.float(), noise.float(), t).to(dtype)
        with torch.autocast("cuda", dtype=torch.float16):
            pred = unet(noisy, t, embeds_b.float(),
                        added_cond_kwargs={"text_embeds": pooled_b.float(), "time_ids": time_ids_b.float()}).sample
        loss = F.mse_loss(pred.float(), noise.float())
        if not torch.isfinite(loss):
            raise RuntimeError(f"training loss non-finite at step {step}: {loss.item()}")
        loss.backward()
        torch.nn.utils.clip_grad_norm_(params, 1.0)
        opt.step()
        opt.zero_grad(set_to_none=True)
        if step % 50 == 0:
            print(f"[train] step {step}/{TRAIN_STEPS} loss {loss.item():.4f}", flush=True)
    unet.save_lora_adapter(out_dir)
    del unet, opt
    torch.cuda.empty_cache()
    print(f"[train] done steps={TRAIN_STEPS} batch={TRAIN_BATCH} secs={time.time()-t0:.0f}", flush=True)


def _optional(label, fn, *args, **kwargs):
    """Run an optional diffusers optimization; never crash the job on it.

    Kaggle's preinstalled diffusers drifts ahead of pinned docs: e.g.
    pipe.enable_vae_tiling() was removed (moved to pipe.vae.enable_tiling())
    and killed a finished training at generation stage 2026-12-24.
    """
    try:
        fn(*args, **kwargs)
        print(f"[generate] {label}: ok", flush=True)
        return True
    except Exception as e:  # noqa: BLE001
        print(f"[generate] {label}: skipped ({e})", flush=True)
        return False


def generate(lora_dir, style, background, outfit, pack_size, presentation=None):
    import torch
    from diffusers import AutoencoderKL, StableDiffusionXLPipeline

    base_src, vae_src = resolve_weights()
    vae = AutoencoderKL.from_pretrained(vae_src, torch_dtype=torch.float16)
    pipe = StableDiffusionXLPipeline.from_pretrained(
        base_src, vae=vae, torch_dtype=torch.float16, variant="fp16",
        use_safetensors=True).to("cuda")
    # VAE tiling/slicing: location moved across diffusers versions
    # (pipe.enable_vae_tiling -> pipe.vae.enable_tiling). Optional
    # memory optimization only; 768x1024 fits T4 without it.
    if hasattr(pipe, "enable_vae_tiling"):
        _optional("vae_tiling(pipe)", pipe.enable_vae_tiling)
    elif hasattr(getattr(pipe, "vae", None), "enable_tiling"):
        _optional("vae_tiling(vae)", pipe.vae.enable_tiling)
    if hasattr(pipe, "enable_vae_slicing"):
        _optional("vae_slicing(pipe)", pipe.enable_vae_slicing)
    elif hasattr(getattr(pipe, "vae", None), "enable_slicing"):
        _optional("vae_slicing(vae)", pipe.vae.enable_slicing)
    # NOTE: no attention slicing (saves VRAM, costs speed; fits without).
    # SDPA mem-efficient backend (T4 has no flash-attn); diffusers uses
    # SDPA by default when available.
    try:
        torch.backends.cuda.enable_mem_efficient_sdp(True)
        torch.backends.cuda.enable_math_sdp(False)
    except Exception:
        pass
    # LoRA load is REQUIRED (identity); adapter naming drifts, so name
    # it explicitly and guard the weight-setting call.
    try:
        pipe.load_lora_weights(lora_dir, adapter_name="hpm")
        adapter = "hpm"
    except TypeError:
        pipe.load_lora_weights(lora_dir)
        adapter = "default_0"
    present = set()
    try:
        present = set(pipe.get_list_adapters().get("unet", []))
    except Exception:
        pass
    print(f"[generate] adapters present={present}", flush=True)
    if present and adapter not in present:
        adapter = next(iter(present))
    if not present:
        raise RuntimeError("LoRA adapter did not load (no adapters present); refusing base-model generation")
    if hasattr(pipe, "set_adapters"):
        pipe.set_adapters([adapter], adapter_weights=[1.0])  # full LoRA identity weight (was 0.9)
    backgrounds = [background] + [b for b in BG_PROMPT if b != background]
    images_b64 = []
    for i in range(pack_size):
        bg = BG_PROMPT[backgrounds[i % len(backgrounds)]]
        subject = subject_for(presentation)
        prompt = (
            f"{STYLE_PROMPT.get(style, STYLE_PROMPT['corporate'])} of {TRIGGER} {subject}, "
            f"the same {subject}, same gender presentation, "
            f"wearing a {outfit}, {bg}, head and shoulders, looking at camera, "
            "natural expression, soft studio lighting, photorealistic, "
            "natural skin texture, sharp focus, 85mm portrait lens")
        img = pipe(prompt, negative_prompt=NEGATIVE + negative_for(presentation), width=768, height=1024,
                   num_inference_steps=GEN_STEPS, guidance_scale=6.0,
                   generator=torch.Generator("cuda").manual_seed(1000 + i)).images[0]
        buf = io.BytesIO()
        img.save(buf, "JPEG", quality=92)
        images_b64.append(base64.b64encode(buf.getvalue()).decode())
        print(f"[generate] {i + 1}/{pack_size}", flush=True)
    return images_b64


def callback(cfg, payload):
    import requests

    for attempt in range(3):
        try:
            r = requests.post(cfg["callback_url"], json=payload, timeout=120,
                              headers={"X-Webhook-Secret": cfg.get("webhook_secret", "")})
            if r.ok:
                return True
            print(f"[callback] attempt {attempt} -> {r.status_code} {r.text[:200]}", flush=True)
        except Exception as e:  # noqa: BLE001
            print(f"[callback] attempt {attempt} failed: {e}", flush=True)
        time.sleep(10 * (attempt + 1))
    return False


def main():
    cfg = load_config()
    order_id = cfg["order_id"]
    started = time.time()
    work = tempfile.mkdtemp(prefix=f"hpm-{order_id}-")
    status = "failed"
    try:
        ensure_deps()
        print(f"[timing] deps secs={time.time()-started:.0f}", flush=True)
        selfie_paths = download_selfies(cfg["selfie_urls"][:12], work)
        print(f"[job] order={order_id} selfies={len(selfie_paths)}", flush=True)
        lora_dir = os.path.join(work, "lora")
        presentation = cfg.get("presentation")
        print(f"[identity] order presentation={presentation or 'unspecified (neutral person)'}", flush=True)
        train_lora(selfie_paths, lora_dir, presentation)
        print(f"[timing] through_train secs={time.time()-started:.0f}", flush=True)
        images = generate(lora_dir, cfg.get("style", "corporate"),
                          cfg.get("background", "studio gray"),
                          cfg.get("outfit", "business suit"),
                          max(1, min(12, int(cfg.get("pack_size", 8)))),
                          presentation)
        print(f"[timing] through_generate secs={time.time()-started:.0f}", flush=True)
        ok = callback(cfg, {"order_id": order_id, "status": "ready", "images_b64": images,
                            "provider": "kaggle",
                            "elapsed_seconds": round(time.time() - started)})
        status = "ready" if ok else "callback_failed"
        print(f"[job] order={order_id} ready callback_ok={ok}", flush=True)
    except Exception as e:  # noqa: BLE001
        print(f"[job] order={order_id} FAILED: {e}", flush=True)
        callback(cfg, {"order_id": order_id, "status": "failed",
                       "error": str(e)[:500], "provider": "kaggle"})
        raise
    finally:
        shutil.rmtree(work, ignore_errors=True)  # selfies + LoRA never persist
        try:
            with open("/kaggle/working/status.txt", "w") as f:
                f.write(f"order={order_id} status={status}\n")
        except Exception:
            pass


if __name__ == "__main__":
    main()
