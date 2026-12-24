"""
HeadshotProMax — Modal LoRA pipeline (DreamBooth-style, per customer).

Flow:
  Render server POSTs to the `submit` web endpoint with short-lived signed
  selfie URLs + a callback URL. We spawn the GPU job and return immediately.
  The GPU job (L4, 24 GB — payment method required on Modal) trains a small LoRA on the customer's selfies
  (550 steps batch 2, SDXL base, identity loss) or runs face_tower
  inpainting, generates the headshot pack, POSTs the images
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
import subprocess
import sys
import tempfile
import time

import modal

APP_NAME = "headshotpromax"
BASE_MODEL = os.environ.get("BASE_MODEL", "stabilityai/stable-diffusion-xl-base-1.0")
TRIGGER = "sks"  # rare token bound to the customer's face during training
TRAIN_STEPS = int(os.environ.get("TRAIN_STEPS", "550"))  # batch 2 => 1100 samples (Kaggle recipe)
TRAIN_BATCH = 2
GEN_STEPS = 25
LORA_RANK = 16
RESOLUTION = 768  # training res
IDENTITY_LAMBDA = float(os.environ.get("HPM_IDENTITY_LAMBDA", "1.0"))
IDENTITY_T_MAX = 600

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
        "facenet-pytorch==2.6.0",
        "opencv-python-headless==4.10.0.84",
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
    if not order_id or len(selfie_urls) < 6 or not callback_url:
        raise HTTPException(status_code=400, detail="order_id, >=6 selfie_urls, callback_url required")
    mode = payload.get("generation_mode") or "lora"
    if mode not in ("lora", "face_tower"):
        raise HTTPException(status_code=400, detail="generation_mode must be lora or face_tower")
    call = train_and_generate.spawn(
        order_id=order_id,
        selfie_urls=selfie_urls[:12],
        style=payload.get("style", "corporate"),
        background=payload.get("background", "studio gray"),
        outfit=payload.get("outfit", "business suit"),
        presentation=payload.get("presentation"),
        pack_size=max(1, min(12, int(payload.get("pack_size", 8)))),
        callback_url=callback_url,
        generation_mode=mode,
    )
    return {"accepted": True, "job_id": call.object_id, "order_id": order_id}


def _download_selfies(urls, dest_dir, square=True):
    import requests
    from PIL import Image, ImageOps

    paths = []
    for i, url in enumerate(urls):
        r = requests.get(url, timeout=60)
        r.raise_for_status()
        img = Image.open(io.BytesIO(r.content))
        img = ImageOps.exif_transpose(img).convert("RGB")
        if not square:  # face_tower: keep original aspect for portrait canvas
            p = os.path.join(dest_dir, f"selfie-{i}.jpg")
            img.save(p, "JPEG", quality=92)
            paths.append(p)
            continue
        # Center-crop square, resize to training resolution.
        w, h = img.size
        side = min(w, h)
        img = img.crop(((w - side) // 2, (h - side) // 2, (w + side) // 2, (h + side) // 2))
        img = img.resize((RESOLUTION, RESOLUTION), Image.LANCZOS)
        p = os.path.join(dest_dir, f"selfie-{i}.jpg")
        img.save(p, "JPEG", quality=92)
        paths.append(p)
    return paths


def _detect_face_box(img):
    """(x,y,w,h) largest face via OpenCV Haar if available, else None."""
    try:
        import cv2
        import numpy as np
        cascade_path = os.path.join(cv2.data.haarcascades,
                                    "haarcascade_frontalface_default.xml")
        cascade = cv2.CascadeClassifier(cascade_path)
        gray = cv2.cvtColor(np.array(img), cv2.COLOR_RGB2GRAY)
        faces = cascade.detectMultiScale(gray, scaleFactor=1.1,
                                         minNeighbors=5, minSize=(60, 60))
        if len(faces):
            x, y, w, h = max(faces, key=lambda f: f[2] * f[3])
            return int(x), int(y), int(w), int(h)
    except Exception as e:  # noqa: BLE001 - heuristic fallback below
        print(f"[identity] cv2 detect unavailable ({e})", flush=True)
    return None


# ---------- Identity embedding loss ----------
# ArcFace via insightface is ONNX (onnxruntime): no gradient w.r.t. the
# input image, so it cannot backpropagate into the LoRA. Use a PyTorch
# face-identity encoder instead, in order:
#   1. FaceNet InceptionResnetV1 (VGGFace2) via facenet-pytorch — true
#      face-identity embedding, differentiable, 160x160 input in [-1,1].
#   2. DINOv2-small (transformers) — generic visual embedding of face crop.
#   3. CLIP ViT-B/32 vision (transformers) — same fallback role.
# If all fail, training continues diffusion-only and logs it loudly.
def _face_crop_box(img):
    """Expanded face box (x0,y0,x1,y1) in a 768 square selfie, or heuristic."""
    W, H = img.size
    box = _detect_face_box(img)
    if box:
        x, y, w, h = box
        mx, my = w * 0.32, h * 0.38  # hair, ears, beard, chin
        x0, y0, x1, y1 = x - mx, y - my, x + w + mx, y + h + my
    else:
        x0, y0, x1, y1 = W * 0.20, H * 0.04, W * 0.80, H * 0.66
    x0, y0 = max(0, int(x0)), max(0, int(y0))
    x1, y1 = min(W, int(x1)), min(H, int(y1))
    if x1 - x0 < 80 or y1 - y0 < 80:  # degenerate detection: center crop
        x0, y0, x1, y1 = int(W * 0.2), int(H * 0.04), int(W * 0.8), int(H * 0.66)
    return x0, y0, x1, y1


def _load_identity_encoder(device):
    """(name, embed_fn, input_size) or (None, None, None). embed_fn takes a
    float tensor [B,3,S,S] in [-1,1] and returns L2-normalized embeddings.
    Encoder weights are frozen; gradients flow to the input image only."""
    import torch
    import torch.nn.functional as F

    # 1) FaceNet (face identity)
    try:
        try:
            from facenet_pytorch import InceptionResnetV1
        except ImportError:
            print("[identity] installing facenet-pytorch (--no-deps)", flush=True)
            subprocess.check_call([sys.executable, "-m", "pip", "install", "-q",
                                   "--no-cache-dir", "--no-deps", "facenet-pytorch"])
            from facenet_pytorch import InceptionResnetV1
        model = InceptionResnetV1(pretrained="vggface2", classify=False)
        model.to(device).eval().requires_grad_(False)

        def embed_facenet(x):
            # VGGFace2 preprocessing is (px-127.5)/128 ~= x in [-1,1].
            return F.normalize(model(x.float()).float(), dim=-1)

        print(f"[identity] encoder=facenet-vggface2 device={device}", flush=True)
        return "facenet-vggface2", embed_facenet, 160
    except Exception as e:  # noqa: BLE001 - fall through to generic encoders
        print(f"[identity] facenet unavailable ({e}); trying DINOv2", flush=True)

    # 2) DINOv2-small (generic, face-crop embedding)
    try:
        from transformers import AutoModel
        model = AutoModel.from_pretrained("facebook/dinov2-small")
        model.to(device).eval().requires_grad_(False)
        mean = torch.tensor([0.485, 0.456, 0.406], device=device).view(1, 3, 1, 1)
        std = torch.tensor([0.229, 0.224, 0.225], device=device).view(1, 3, 1, 1)

        def embed_dino(x):
            px = ((x.float().clamp(-1, 1) + 1) / 2 - mean) / std
            out = model(pixel_values=px)
            emb = getattr(out, "pooler_output", None)
            if emb is None:
                emb = out.last_hidden_state[:, 0]
            return F.normalize(emb.float(), dim=-1)

        print(f"[identity] encoder=dinov2-small device={device}", flush=True)
        return "dinov2-small", embed_dino, 224
    except Exception as e:  # noqa: BLE001
        print(f"[identity] dinov2 unavailable ({e}); trying CLIP", flush=True)

    # 3) CLIP ViT-B/32 vision
    try:
        from transformers import CLIPVisionModel
        model = CLIPVisionModel.from_pretrained("openai/clip-vit-base-patch32")
        model.to(device).eval().requires_grad_(False)
        mean = torch.tensor([0.48145466, 0.4578275, 0.40821073], device=device).view(1, 3, 1, 1)
        std = torch.tensor([0.26862954, 0.26130258, 0.27577711], device=device).view(1, 3, 1, 1)

        def embed_clip(x):
            px = ((x.float().clamp(-1, 1) + 1) / 2 - mean) / std
            out = model(pixel_values=px)
            return F.normalize(out.pooler_output.float(), dim=-1)

        print(f"[identity] encoder=clip-vit-b32 device={device}", flush=True)
        return "clip-vit-b32", embed_clip, 224
    except Exception as e:  # noqa: BLE001
        print(f"[identity] ALL encoders unavailable ({e}); diffusion-only", flush=True)
        return None, None, None


def _crop_resize_batch(images, boxes, size):
    """images [B,3,H,W] in [-1,1], boxes per-item (x0,y0,x1,y1) -> [B,3,size,size].
    Tensor slicing + interpolate: fully differentiable w.r.t. images."""
    import torch
    import torch.nn.functional as F
    crops = []
    for i, (x0, y0, x1, y1) in enumerate(boxes):
        crop = images[i:i + 1, :, y0:y1, x0:x1]
        crops.append(F.interpolate(crop.float(), size=(size, size),
                                   mode="bilinear", align_corners=False))
    return torch.cat(crops).clamp(-1, 1)


def _train_lora(selfie_paths, out_dir, presentation=None):
    """DreamBooth LoRA on SDXL UNet. Latents + text embeddings are cached
    up front, so each step is just UNet forward/backward (batch 1,
    gradient checkpointing) — fp32 master UNet + fp16 autocast on L4 24GB.
    Pure-fp16 training NaN'd on Kaggle 2026-12-24; never regress that."""
    import torch
    import torch.nn.functional as F
    from diffusers import AutoencoderKL, DDPMScheduler, StableDiffusionXLPipeline
    from peft import LoraConfig
    from PIL import Image

    device = "cuda"
    dtype = torch.float16  # autocast compute dtype; UNet master weights fp32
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
    id_device = device
    id_name, id_embed, id_size = (None, None, None)
    if IDENTITY_LAMBDA > 0:
        id_name, id_embed, id_size = _load_identity_encoder(id_device)
    face_boxes = []
    ref_embeds = None
    with torch.no_grad():
        latents = []
        ref_crops = []
        for p in selfie_paths:
            img = Image.open(p)
            box = _face_crop_box(img)
            face_boxes.append(box)
            px = torch.from_numpy(
                __import__("numpy").array(img, dtype="float32") / 127.5 - 1.0
            ).permute(2, 0, 1).unsqueeze(0)
            if id_embed is not None:
                ref_crops.append(_crop_resize_batch(px, [box], id_size))
            latents.append(vae.encode(px.to(device, dtype=dtype)).latent_dist.sample() * vae.config.scaling_factor)
        latents = torch.cat(latents)
        if id_embed is not None:
            with torch.autocast("cuda", dtype=torch.float16):
                ref_embeds = id_embed(torch.cat(ref_crops).to(id_device))
            print(f"[identity] encoder={id_name} lambda={IDENTITY_LAMBDA} boxes={face_boxes}", flush=True)

        def encode(text, tok, enc):
            ids = tok(text, padding="max_length", max_length=tok.model_max_length,
                      truncation=True, return_tensors="pt").input_ids.to(device)
            out = enc(ids, output_hidden_states=True)
            return out.hidden_states[-2], out[0]  # penultimate hidden, pooled (enc2)

        emb1, _ = encode(prompt, tokenizer, text_encoder)
        emb2, pooled = encode(prompt, tokenizer_2, text_encoder_2)
        prompt_embeds = torch.cat([emb1, emb2], dim=-1)
    del text_encoder, text_encoder_2
    if id_embed is None:
        del vae
        vae = None
    torch.cuda.empty_cache()

    unet.to(device).to(torch.float32)  # fp32 master; pure fp16 NaNs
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
    opt = torch.optim.AdamW(params, lr=1.5e-4,  # batch 2
                              betas=(0.9, 0.999), weight_decay=1e-2)
    scheduler = DDPMScheduler.from_pretrained(BASE_MODEL, subfolder="scheduler")
    time_ids = torch.tensor([[RESOLUTION, RESOLUTION, 0, 0, RESOLUTION, RESOLUTION]],
                             device=device, dtype=dtype)
    n = latents.shape[0]
    embeds_b = prompt_embeds.repeat(TRAIN_BATCH, 1, 1)
    pooled_b = pooled.repeat(TRAIN_BATCH, 1)
    time_ids_b = time_ids.repeat(TRAIN_BATCH, 1)
    alphas_cumprod = scheduler.alphas_cumprod.to(device).float()
    id_cos_history = []
    unet.train()
    for step in range(TRAIN_STEPS):
        idx = torch.randint(0, n, (TRAIN_BATCH,), device=device)
        clean = latents[idx]
        noise = torch.randn_like(clean)
        t = torch.randint(0, scheduler.config.num_train_timesteps, (TRAIN_BATCH,), device=device).long()
        noisy = scheduler.add_noise(clean.float(), noise.float(), t).to(dtype)
        with torch.autocast("cuda", dtype=torch.float16):
            pred = unet(noisy, t, embeds_b.float(),
                        added_cond_kwargs={"text_embeds": pooled_b.float(),
                                           "time_ids": time_ids_b.float()}).sample
        diff_loss = F.mse_loss(pred.float(), noise.float())
        loss = diff_loss
        id_loss_val = cos_val = None
        if id_embed is not None and bool((t <= IDENTITY_T_MAX).any()):
            mask = t <= IDENTITY_T_MAX
            ab = alphas_cumprod[t[mask]].view(-1, 1, 1, 1)
            x0_hat = ((noisy.float()[mask] - torch.sqrt(1 - ab) * pred.float()[mask])
                      / torch.sqrt(ab)).clamp(-1.5, 1.5)
            with torch.autocast("cuda", dtype=torch.float16):
                decoded = vae.decode(
                    (x0_hat / vae.config.scaling_factor).to(id_device, dtype=dtype)
                ).sample.float()
                boxes = [face_boxes[int(i)] for i in idx[mask].tolist()]
                crops = _crop_resize_batch(decoded, boxes, id_size)
                emb = id_embed(crops.to(id_device))
            cos = (emb * ref_embeds[idx[mask].to(id_device)]).sum(dim=-1)
            id_loss = (1 - cos).mean()
            loss = diff_loss + IDENTITY_LAMBDA * id_loss
            id_loss_val, cos_val = id_loss.item(), cos.mean().item()
            id_cos_history.append(cos_val)
        if not torch.isfinite(loss):
            raise RuntimeError(f"training loss non-finite at step {step}: {loss.item()}")
        loss.backward()
        torch.nn.utils.clip_grad_norm_(params, 1.0)
        opt.step()
        opt.zero_grad(set_to_none=True)
        if step % 25 == 0:
            extra = (f" id_loss {id_loss_val:.4f} id_cos {cos_val:.3f}"
                     if id_loss_val is not None else " id_loss skipped(t)")
            print(f"[train] step {step}/{TRAIN_STEPS} loss {loss.item():.4f} diff {diff_loss.item():.4f}{extra}", flush=True)
    if id_cos_history:
        k = min(50, len(id_cos_history) // 2) or 1
        print(f"[identity] applied={len(id_cos_history)}/{TRAIN_STEPS} cos_first{k}={sum(id_cos_history[:k])/k:.3f} cos_last{k}={sum(id_cos_history[-k:])/k:.3f}", flush=True)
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
                   num_inference_steps=GEN_STEPS, guidance_scale=6.0,
                   generator=torch.Generator("cuda").manual_seed(1000 + i)).images[0]
        buf = io.BytesIO()
        img.save(buf, "JPEG", quality=92)
        images_b64.append(base64.b64encode(buf.getvalue()).decode())
        print(f"[generate] {i + 1}/{pack_size}", flush=True)
    return images_b64



# ---------- Face + Head tower (no training, ported from Kaggle kernel) ----------
def _head_ellipse(img):
    W, H = img.size
    box = _detect_face_box(img)
    if box:
        x, y, w, h = box
        cx, cy = x + w / 2, y + h / 2
        x0, x1 = cx - w * 0.85, cx + w * 0.85
        y0, y1 = cy - h * 0.95, cy + h * 0.85
    else:
        x0, x1, y0, y1 = W * 0.22, W * 0.78, H * 0.04, H * 0.52
    return (max(0, x0), max(0, y0), min(W, x1), min(H, y1))


def _portrait_canvas(img, width=768, height=1024):
    from PIL import Image
    img = img.convert("RGB")
    scale = max(width / img.width, height / img.height)
    img = img.resize((round(img.width * scale), round(img.height * scale)),
                     Image.LANCZOS)
    left = (img.width - width) // 2
    top = max(0, min(img.height - height, round((img.height - height) * 0.25)))
    return img.crop((left, top, left + width, top + height))


def _generate_face_tower(selfie_paths, style, background, outfit, pack_size,
                         presentation=None):
    """SDXL inpainting regenerates outfit/background only (clean studio
    backdrop, never the selfie room); original head composited back."""
    import torch
    from diffusers import AutoencoderKL, StableDiffusionXLInpaintPipeline
    from PIL import Image, ImageDraw, ImageFilter

    vae = AutoencoderKL.from_pretrained(
        "madebyollin/sdxl-vae-fp16-fix", torch_dtype=torch.float16)
    pipe = StableDiffusionXLInpaintPipeline.from_pretrained(
        BASE_MODEL, vae=vae, torch_dtype=torch.float16, variant="fp16",
        use_safetensors=True).to("cuda")
    studio = ["warm beige", "studio gray", "soft white"]
    backgrounds = [background if background in studio else "warm beige"] + \
        [b for b in studio if b != background]
    subject = _subject_for(presentation)
    images_b64 = []
    for i in range(pack_size):
        src = _portrait_canvas(Image.open(selfie_paths[i % len(selfie_paths)]))
        head = _head_ellipse(src)
        mask = Image.new("L", src.size, 255)
        ImageDraw.Draw(mask).ellipse(head, fill=0)
        mask = mask.filter(ImageFilter.GaussianBlur(6))
        bg = BG_PROMPT[backgrounds[i % len(backgrounds)]]
        prompt = (
            f"{STYLE_PROMPT.get(style, STYLE_PROMPT['corporate'])} of the same {subject}, "
            f"same gender presentation, wearing a {outfit}, {bg}, "
            "clean seamless studio background, plain backdrop, "
            "head and shoulders, soft studio lighting, photorealistic, "
            "natural skin texture, sharp focus, 85mm portrait lens")
        out = pipe(prompt=prompt,
                   negative_prompt=(NEGATIVE + _negative_for(presentation) +
                                    ", room, interior, bedroom, living room, "
                                    "furniture, sofa, bed, door, window, "
                                    "wall decor, cluttered background, "
                                    "home background, selfie background"),
                   image=src, mask_image=mask, width=768, height=1024,
                   strength=1.0, guidance_scale=7.5,
                   num_inference_steps=GEN_STEPS,
                   generator=torch.Generator("cuda").manual_seed(2000 + i)).images[0]
        hx0, hy0, hx1, hy1 = head
        mx, my = (hx1 - hx0) * 0.04, (hy1 - hy0) * 0.03
        alpha = Image.new("L", src.size, 0)
        ImageDraw.Draw(alpha).ellipse(
            (hx0 + mx, hy0 + my, hx1 - mx, hy1 - my), fill=255)
        alpha = alpha.filter(ImageFilter.GaussianBlur(8))
        out = Image.composite(src, out.convert("RGB"), alpha)
        buf = io.BytesIO()
        out.save(buf, "JPEG", quality=92)
        images_b64.append(base64.b64encode(buf.getvalue()).decode())
        print(f"[face_tower] {i + 1}/{pack_size}", flush=True)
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
    gpu="L4",  # 24 GB, ~$0.74/hr Dec 2026; payment method required.
    # L4 (not T4): fp32-master UNet + identity VAE/FaceNet on one GPU,
    # batch 2, faster. A10 ~$0.99/hr is the fallback if L4 capacity lags.
    cpu=2.0,
    memory=8192,
    max_containers=3,  # cost cap; orders beyond this queue on Modal
    secrets=[secret],
    volumes={"/cache": hf_cache},
    timeout=3600,
    scaledown_window=60,
)
def train_and_generate(order_id, selfie_urls, style, background, outfit, pack_size, callback_url, presentation=None, generation_mode="lora"):
    work = tempfile.mkdtemp(prefix=f"hpm-{order_id}-")
    started = time.time()
    try:
        mode = generation_mode if generation_mode in ("lora", "face_tower") else "lora"
        selfie_paths = _download_selfies(selfie_urls, work, square=(mode == "lora"))
        print(f"[job] order={order_id} mode={mode} selfies={len(selfie_paths)}", flush=True)
        if mode == "face_tower":
            images = _generate_face_tower(selfie_paths, style, background,
                                          outfit, pack_size, presentation)
        else:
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
