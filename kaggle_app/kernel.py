"""
HeadshotProMax — Kaggle GPU LoRA kernel (free T4, per customer).

Pushed per order by the Render server as a PRIVATE Kaggle script kernel
(machine_shape NvidiaTeslaT4, internet on). The server injects the order
config by replacing the ORDER_CONFIG placeholder line below; for manual
runs set env HPM_ORDER_CONFIG to a JSON string instead.

Config: {order_id, selfie_urls (signed, 2h), style, background, outfit, presentation,
generation_mode ('lora' default | 'face_tower'), pack_size, callback_url, webhook_secret}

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
import re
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
# Identity loss (2026-12-24: LoRA outputs were a consistent generic man,
# not the user — diffusion MSE alone does not penalize wrong identity).
# loss = diffusion_mse + IDENTITY_LAMBDA * (1 - cos(face_emb(x0_hat crop),
# face_emb(selfie crop))) where x0_hat is the predicted clean latent at
# timestep t, VAE-decoded differentiably. Only applied at t <= IDENTITY_T_MAX:
# at high t x0_hat is blurry/unstable and face embeddings are meaningless.
IDENTITY_LAMBDA = float(os.environ.get("HPM_IDENTITY_LAMBDA", "1.0"))
IDENTITY_T_MAX = 600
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


def download_selfies_raw(urls, dest_dir):
    """Original-aspect selfies for face_tower (no square center crop)."""
    import requests
    from PIL import Image, ImageOps
    paths = []
    for i, url in enumerate(urls):
        r = requests.get(url, timeout=60)
        r.raise_for_status()
        img = ImageOps.exif_transpose(Image.open(io.BytesIO(r.content))).convert("RGB")
        p = os.path.join(dest_dir, f"raw-{i}.jpg")
        img.save(p, "JPEG", quality=94)
        paths.append(p)
    return paths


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
    # Identity encoder + VAE decode live on the 2nd T4 when present, so
    # they never compete with the fp32 UNet for VRAM on cuda:0.
    id_device = "cuda:1" if torch.cuda.device_count() > 1 else device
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
            px = torch.from_numpy(np.array(img, dtype="float32") / 127.5 - 1.0)
            px = px.permute(2, 0, 1).unsqueeze(0)
            if id_embed is not None:
                ref_crops.append(_crop_resize_batch(px, [box], id_size))
            latents.append(vae.encode(px.to(device, dtype=dtype)).latent_dist.sample()
                           * vae.config.scaling_factor)
        latents = torch.cat(latents)
        print(f"[identity] face_boxes={face_boxes}", flush=True)
        if id_embed is not None:
            with torch.autocast("cuda", dtype=torch.float16):
                ref_embeds = id_embed(torch.cat(ref_crops).to(id_device))
            # Sanity: self-similarity of distinct selfies should be high
            # for a face encoder (same person), near 1 on the diagonal.
            sim = (ref_embeds @ ref_embeds.T).float()
            off = sim[~torch.eye(len(sim), dtype=torch.bool, device=sim.device)]
            print(f"[identity] encoder={id_name} lambda={IDENTITY_LAMBDA} "
                  f"t_max={IDENTITY_T_MAX} ref_selfie_cos_mean={off.mean().item():.3f} "
                  f"min={off.min().item():.3f}", flush=True)

        def encode(text, tok, enc):
            ids = tok(text, padding="max_length", max_length=tok.model_max_length,
                      truncation=True, return_tensors="pt").input_ids.to(device)
            out = enc(ids, output_hidden_states=True)
            return out.hidden_states[-2], out[0]

        emb1, _ = encode(prompt, tokenizer, text_encoder)
        emb2, pooled = encode(prompt, tokenizer_2, text_encoder_2)
        prompt_embeds = torch.cat([emb1, emb2], dim=-1)
    del text_encoder, text_encoder_2
    if id_embed is not None:
        vae.to(id_device)  # differentiable decode of predicted x0
        vae.eval().requires_grad_(False)
    else:
        del vae
        vae = None
    torch.cuda.empty_cache()

    unet.to(device).to(torch.float32)  # fp32 master weights; pure fp16 training NaNs
    unet.requires_grad_(False)
    _cfg = LoraConfig(r=LORA_RANK, lora_alpha=LORA_RANK,
                      init_lora_weights="gaussian",
                      target_modules=["to_k", "to_q", "to_v", "to_out.0"])
    try:
        unet.add_adapter(_cfg, adapter_name=ADAPTER_NAME)
    except TypeError:
        unet.add_adapter(_cfg)  # old diffusers: name is "default"
    _train_adapter = ADAPTER_NAME if ADAPTER_NAME in getattr(unet, "peft_config", {}) else "default"
    print(f"[train] adapter={_train_adapter} peft_config={list(getattr(unet, 'peft_config', {}))}", flush=True)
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
    alphas_cumprod = scheduler.alphas_cumprod.to(device).float()
    id_cos_history = []
    t0 = time.time()
    for step in range(TRAIN_STEPS):
        idx = torch.randint(0, n, (TRAIN_BATCH,), device=device)
        clean = latents[idx]
        noise = torch.randn_like(clean)
        t = torch.randint(0, scheduler.config.num_train_timesteps, (TRAIN_BATCH,), device=device).long()
        noisy = scheduler.add_noise(clean.float(), noise.float(), t).to(dtype)
        with torch.autocast("cuda", dtype=torch.float16):
            pred = unet(noisy, t, embeds_b.float(),
                        added_cond_kwargs={"text_embeds": pooled_b.float(), "time_ids": time_ids_b.float()}).sample
        diff_loss = F.mse_loss(pred.float(), noise.float())
        loss = diff_loss
        id_loss_val = cos_val = None
        if id_embed is not None:
            mask = t <= IDENTITY_T_MAX
            if bool(mask.any()):
                # Predicted clean latent x0_hat from epsilon prediction.
                ab = alphas_cumprod[t[mask]].view(-1, 1, 1, 1)
                x0_hat = (noisy.float()[mask]
                          - torch.sqrt(1 - ab) * pred.float()[mask]) / torch.sqrt(ab)
                x0_hat = x0_hat.clamp(-1.5, 1.5)
                # Differentiable VAE decode (frozen VAE, grad to x0_hat
                # -> pred -> LoRA), face-crop with the SAME box as the
                # source selfie (x0_hat has the selfie's composition).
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
            print(f"[train] step {step}/{TRAIN_STEPS} loss {loss.item():.4f} "
                  f"diff {diff_loss.item():.4f}{extra}", flush=True)
    if id_cos_history:
        k = min(50, len(id_cos_history) // 2) or 1
        print(f"[identity] applied_steps={len(id_cos_history)}/{TRAIN_STEPS} "
              f"cos_first{k}={sum(id_cos_history[:k]) / k:.3f} "
              f"cos_last{k}={sum(id_cos_history[-k:]) / k:.3f}", flush=True)
    try:
        unet.save_lora_adapter(out_dir, adapter_name=_train_adapter,
                               weight_name=LORA_WEIGHT_NAME)
    except TypeError:
        unet.save_lora_adapter(out_dir, adapter_name=_train_adapter)
    _verify_saved_lora(out_dir, unet=unet)  # fail fast, before generation
    del unet, opt, vae, id_embed, ref_embeds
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
    _load_lora_into_pipe(pipe, lora_dir)  # REQUIRED; asserts adapter present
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



# ---------- Face + Head tower (prototype, no training) ----------
# Tower 1 (identity): detect face in a selfie, preserve head/face pixels.
# Tower 2 (generation): SDXL inpainting regenerates ONLY outfit/background
# (mask = everything except an expanded feathered head ellipse), then the
# original head ellipse is composited back so face pixels are the user's.
# Tradeoff vs LoRA: much faster (no training), identity exact, but pose/
# expression/lighting come from the selfie and blending can show at edges.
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
        print(f"[face_tower] cv2 detect unavailable ({e})", flush=True)
    return None

def _head_ellipse(img):
    """Expanded head box (hair/chin/ears) around detected face or heuristic."""
    W, H = img.size
    box = _detect_face_box(img)
    if box:
        x, y, w, h = box
        cx, cy = x + w / 2, y + h / 2
        # expand: hair above, chin/jaw below, ears/hair sides
        x0, x1 = cx - w * 0.85, cx + w * 0.85
        y0, y1 = cy - h * 0.95, cy + h * 0.85
        print(f"[face_tower] face box={box} head=({x0:.0f},{y0:.0f},{x1:.0f},{y1:.0f})", flush=True)
    else:
        # Selfie heuristic: head centered upper-middle.
        x0, x1, y0, y1 = W * 0.22, W * 0.78, H * 0.04, H * 0.52
        print("[face_tower] no face detected, heuristic head ellipse", flush=True)
    return (max(0, x0), max(0, y0), min(W, x1), min(H, y1))

def _portrait_canvas(img, width=768, height=1024):
    """Center-crop/resize selfie to portrait canvas, face-biased upward."""
    from PIL import Image
    img = img.convert("RGB")
    scale = max(width / img.width, height / img.height)
    img = img.resize((round(img.width * scale), round(img.height * scale)),
                     Image.LANCZOS)
    left = (img.width - width) // 2
    top = max(0, min(img.height - height, round((img.height - height) * 0.25)))
    return img.crop((left, top, left + width, top + height))

def generate_face_tower(selfie_paths, style, background, outfit, pack_size,
                        presentation=None):
    import torch
    from diffusers import AutoencoderKL, StableDiffusionXLInpaintPipeline
    from PIL import Image, ImageDraw, ImageFilter

    base_src, vae_src = resolve_weights()
    vae = AutoencoderKL.from_pretrained(vae_src, torch_dtype=torch.float16)
    pipe = StableDiffusionXLInpaintPipeline.from_pretrained(
        base_src, vae=vae, torch_dtype=torch.float16, variant="fp16",
        use_safetensors=True).to("cuda")
    try:
        torch.backends.cuda.enable_mem_efficient_sdp(True)
        torch.backends.cuda.enable_math_sdp(False)
    except Exception:
        pass
    # Face tower: clean studio backdrop ONLY (user 2026-12-24: background
    # must be nice, never the selfie room). Cycle studio variants, never
    # office/outdoor, and regenerate background at full strength.
    studio = ["warm beige", "studio gray", "soft white"]
    backgrounds = [background if background in studio else "warm beige"] + \
        [b for b in studio if b != background]
    subject = subject_for(presentation)
    images_b64 = []
    for i in range(pack_size):
        src = _portrait_canvas(Image.open(selfie_paths[i % len(selfie_paths)]))
        head = _head_ellipse(src)
        # Inpaint mask: white = regenerate (outfit/background), black =
        # preserve head. Small feather only: wide feather leaks the
        # original room background around the head.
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
                   negative_prompt=(NEGATIVE + negative_for(presentation) +
                                    ", room, interior, bedroom, living room, "
                                    "furniture, sofa, bed, door, window, "
                                    "wall decor, cluttered background, "
                                    "home background, selfie background"),
                   image=src, mask_image=mask, width=768, height=1024,
                   strength=1.0, guidance_scale=7.5,
                   num_inference_steps=GEN_STEPS,
                   generator=torch.Generator("cuda").manual_seed(2000 + i)).images[0]
        # Composite original head back = face pixels preserved. Shrink
        # ellipse slightly so original room background at ellipse edge
        # is not pasted back as a halo.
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


def main():
    cfg = load_config()
    order_id = cfg["order_id"]
    started = time.time()
    work = tempfile.mkdtemp(prefix=f"hpm-{order_id}-")
    status = "failed"
    try:
        ensure_deps()
        print(f"[timing] deps secs={time.time()-started:.0f}", flush=True)
        _mode_pre = cfg.get("generation_mode") if cfg.get("generation_mode") in ("lora", "face_tower") else "lora"
        selfie_paths = (download_selfies_raw(cfg["selfie_urls"][:12], work)
                        if _mode_pre == "face_tower"
                        else download_selfies(cfg["selfie_urls"][:12], work))
        print(f"[job] order={order_id} selfies={len(selfie_paths)}", flush=True)
        presentation = cfg.get("presentation")
        mode = cfg.get("generation_mode") if cfg.get("generation_mode") in ("lora", "face_tower") else "lora"
        print(f"[identity] order presentation={presentation or 'unspecified (neutral person)'} mode={mode}", flush=True)
        pack = max(1, min(12, int(cfg.get("pack_size", 8))))
        if mode == "face_tower":
            images = generate_face_tower(selfie_paths, cfg.get("style", "corporate"),
                                         cfg.get("background", "studio gray"),
                                         cfg.get("outfit", "business suit"),
                                         pack, presentation)
        else:
            lora_dir = os.path.join(work, "lora")
            train_lora(selfie_paths, lora_dir, presentation)
            print(f"[timing] through_train secs={time.time()-started:.0f}", flush=True)
            images = generate(lora_dir, cfg.get("style", "corporate"),
                              cfg.get("background", "studio gray"),
                              cfg.get("outfit", "business suit"),
                              pack, presentation)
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
