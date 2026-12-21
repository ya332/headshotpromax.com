import 'dotenv/config';
import express from 'express';
import multer from 'multer';
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import Stripe from 'stripe';
import { createClient } from '@supabase/supabase-js';
import sharp from 'sharp';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);
const PORT = process.env.PORT || 3001;
const APP_URL = (process.env.APP_URL || `http://localhost:${PORT}`).replace(/\/$/, '');
const PRICE_CENTS = Number(process.env.PRICE_CENTS || 2000);

const supabase = process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY
  ? createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY)
  : null;
const stripe = process.env.STRIPE_SECRET_KEY ? new Stripe(process.env.STRIPE_SECRET_KEY) : null;
// Cloudflare Workers AI FLUX.2 [klein] 4B: free tier 10,000 neurons/day.
// Multipart input, input images must be <512x512, output image is base64
// in JSON (result.image) or binary depending on gateway response.
const CF_MODEL = process.env.CLOUDFLARE_MODEL || '@cf/black-forest-labs/flux-2-klein-4b';
const PACK_SIZE = Math.min(12, Math.max(1, Number(process.env.PACK_SIZE || 8)));
const cloudflareReady = Boolean(process.env.CLOUDFLARE_ACCOUNT_ID && process.env.CLOUDFLARE_API_TOKEN);

// In-memory fallback so the app runs in demo mode before keys are configured.
// Orders here vanish on restart; production must set Supabase env vars.
const demoOrders = new Map();

const STATUSES = ['created', 'uploaded', 'checkout_started', 'paid', 'queued_for_generation', 'generating', 'ready', 'failed'];
const ALLOWED = {
  style: ['corporate','creative','linkedin','executive'],
  background: ['studio gray','soft white','office blur','outdoor city','warm beige'],
  outfit: ['business suit','blazer and shirt','smart casual sweater','black turtleneck','button-down shirt'],
};
// In-memory per-IP rate limiter (single Render instance; move to Redis if scaled).
const rateBuckets = new Map();
function rateLimit(max, windowMs) {
  return (req, res, next) => {
    const key = `${req.ip}:${req.path.split('/').slice(0,3).join('/')}`;
    const now = Date.now();
    const hits = (rateBuckets.get(key) || []).filter((t) => now - t < windowMs);
    if (hits.length >= max) return res.status(429).json({ error: 'Too many requests. Please wait a minute and try again.' });
    hits.push(now); rateBuckets.set(key, hits);
    if (rateBuckets.size > 10000) rateBuckets.clear();
    next();
  };
}
const maskEmail = (e='') => { const [u,d]=e.split('@'); return d ? `${u.slice(0,2)}***@${d}` : '***'; };
// Admin free checkout: enabled only when ADMIN_ACCESS_CODE is set in env.
// Constant-time compare; the code is never logged or stored.
function isAdminCode(code) {
  const expected = process.env.ADMIN_ACCESS_CODE;
  if (!expected || typeof code !== 'string' || !code) return false;
  const a = crypto.createHash('sha256').update(code).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}
const polling = new Set();
async function sendReadyEmail(order) {
  if (!process.env.RESEND_API_KEY || !process.env.EMAIL_FROM || order._emailed) return;
  try {
    const r = await fetch('https://api.resend.com/emails', { method:'POST',
      headers:{Authorization:`Bearer ${process.env.RESEND_API_KEY}`,'Content-Type':'application/json'},
      body: JSON.stringify({ from: process.env.EMAIL_FROM, to: order.email,
        subject: 'Your HeadshotProMax headshots are ready',
        text: `Your headshots are ready. Download them here: ${APP_URL}/?order=${order.id}` }) });
    if (r.ok) order._emailed = true; else console.error('[email]', r.status, await r.text());
  } catch(e){ console.error('[email]', e); }
}

async function saveOrder(order) {
  if (!supabase) { demoOrders.set(order.id, order); return order; }
  const { data, error } = await supabase.from('orders').upsert(order).select().single();
  if (error) throw error;
  return data;
}

async function getOrder(id) {
  if (!supabase) return demoOrders.get(id) || null;
  const { data, error } = await supabase.from('orders').select('*').eq('id', id).single();
  if (error) return null;
  return data;
}

async function updateOrder(id, patch) {
  const order = await getOrder(id);
  if (!order) return null;
  return saveOrder({ ...order, ...patch, updated_at: new Date().toISOString() });
}

// ---------- AI generation: Cloudflare Workers AI FLUX.2 [klein] ----------
const BG_PROMPT = {
  'studio gray':'seamless studio gray backdrop','soft white':'bright soft white studio backdrop',
  'office blur':'modern office, softly blurred background','outdoor city':'outdoor city street, softly blurred background',
  'warm beige':'warm beige studio backdrop'};
const BG_VARIATIONS = Object.keys(BG_PROMPT);

export function buildCloudflareForm({ prompt, imageBuffer, seed }) {
  const form = new FormData();
  form.append('prompt', prompt);
  form.append('input_image_0', new Blob([imageBuffer], { type: 'image/jpeg' }), 'selfie.jpg');
  form.append('width', '1024'); form.append('height', '1280'); // 4:5 portrait
  if (seed != null) form.append('seed', String(seed));
  return form;
}
export function parseCloudflareImage(contentType, buffer) {
  if (contentType?.startsWith('image/')) return buffer;
  const json = JSON.parse(buffer.toString('utf8'));
  const b64 = json?.result?.image || json?.image;
  if (!json?.success && !b64) throw new Error(`Cloudflare error: ${JSON.stringify(json?.errors || json).slice(0,300)}`);
  if (!b64) throw new Error('Cloudflare returned no image.');
  return Buffer.from(b64.replace(/^data:image\/\w+;base64,/, ''), 'base64');
}

async function generateOne(order, selfieBuffer, i, backgrounds) {
  const small = await sharp(selfieBuffer).rotate()
    .resize(511, 511, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 90 }).toBuffer();
  const bg = backgrounds[i % backgrounds.length];
  const prompt = `Transform this selfie into a professional headshot of the same person, preserving their exact facial identity, age, skin tone and hair. ${order.style} style, wearing a ${order.outfit}, ${BG_PROMPT[bg] || BG_PROMPT['studio gray']}, soft studio lighting, sharp focus, head and shoulders portrait, photorealistic.`;
  const form = buildCloudflareForm({ prompt, imageBuffer: small, seed: 1000 + i });
  const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${process.env.CLOUDFLARE_ACCOUNT_ID}/ai/run/${CF_MODEL}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${process.env.CLOUDFLARE_API_TOKEN}` },
    body: form,
  });
  const buf = Buffer.from(await res.arrayBuffer());
  if (!res.ok) throw new Error(`Cloudflare error ${res.status}: ${buf.toString('utf8').slice(0,300)}`);
  return parseCloudflareImage(res.headers.get('content-type'), buf);
}

async function triggerGeneration(order) {
  if (['generating','ready'].includes(order.status) && order.result_paths?.length) return order;
  if (!cloudflareReady) {
    console.log(`[generation] Order ${order.id} paid; Cloudflare not configured -> queued_for_generation`);
    return updateOrder(order.id, { status: 'queued_for_generation' });
  }
  if (!supabase) throw new Error('Supabase is required for generation (selfie storage).');
  await updateOrder(order.id, { status: 'generating', error: null });
  const { data: files } = await supabase.storage.from('selfies').list(order.id);
  const selfiePaths = (files || []).map((f) => `${order.id}/${f.name}`).sort();
  if (!selfiePaths.length) throw new Error('No uploaded selfies found for this order.');
  const selfies = [];
  for (const path of selfiePaths) {
    const { data, error } = await supabase.storage.from('selfies').download(path);
    if (error || !data) throw new Error('Could not download a selfie for generation.');
    selfies.push(Buffer.from(await data.arrayBuffer()));
  }
  const backgrounds = [order.background, ...BG_VARIATIONS.filter((b) => b !== order.background)];
  // Generate sequentially: free-tier friendly, avoids burst quota/rate errors.
  const resultPaths = []; const errors = [];
  for (let i = 0; i < PACK_SIZE; i++) {
    try {
      const img = await generateOne(order, selfies[i % selfies.length], i, backgrounds);
      const filePath = `${order.id}/headshot-${resultPaths.length + 1}.png`;
      const { error } = await supabase.storage.from('results')
        .upload(filePath, img, { contentType: 'image/png', upsert: true });
      if (error) throw error;
      await supabase.from('results').insert({ order_id: order.id, storage_path: filePath });
      resultPaths.push(filePath);
    } catch (e) { console.error('[generation]', i, e.message); errors.push(e.message); }
  }
  if (!resultPaths.length) {
    // Quota/failure: no paid fallback. Failed status exposes the retry button.
    return updateOrder(order.id, { status: 'failed',
      error: `Generation failed (free daily quota may be exhausted). Please retry later. ${errors[0] || ''}`.slice(0,500) });
  }
  const ready = await updateOrder(order.id, { status: 'ready', result_paths: resultPaths,
    error: errors.length ? `${errors.length} of ${PACK_SIZE} generations failed; delivered ${resultPaths.length}.` : null });
  await sendReadyEmail(ready);
  return ready;
}

// ---------- Stripe webhook (raw body, must come before express.json) ----------
app.post('/api/stripe/webhook', express.raw({ type: 'application/json' }), async (req, res) => {
  if (!stripe || !process.env.STRIPE_WEBHOOK_SECRET) return res.status(503).send('Stripe not configured');
  let event;
  try {
    event = stripe.webhooks.constructEvent(req.body, req.headers['stripe-signature'], process.env.STRIPE_WEBHOOK_SECRET);
  } catch (err) {
    return res.status(400).send(`Webhook signature error: ${err.message}`);
  }
  if (event.type === 'checkout.session.completed') {
    const session = event.data.object;
    const orderId = session.metadata?.order_id;
    if (orderId && session.payment_status === 'paid') {
      try {
        const existing = await getOrder(orderId);
        if (!existing) return res.json({ received: true });
        if (session.amount_total != null && session.amount_total !== existing.amount_cents) {
          console.error('[webhook] amount mismatch', session.amount_total, existing.amount_cents);
          return res.json({ received: true });
        }
        // Idempotent: a webhook retry must not downgrade generating/ready.
        if (['generating','ready'].includes(existing.status)) return res.json({ received: true });
        const order = await updateOrder(orderId, { status: 'paid', stripe_session_id: session.id });
        if (order) await triggerGeneration(order);
      } catch (err) {
        console.error('[webhook] generation trigger failed', err);
        await updateOrder(orderId, { status: 'queued_for_generation', error: String(err.message || err) }).catch(() => {});
      }
    }
  }
  res.json({ received: true });
});

app.use((req,res,next)=>{res.set({'X-Content-Type-Options':'nosniff','X-Frame-Options':'DENY','Referrer-Policy':'no-referrer','Permissions-Policy':'camera=(), microphone=(), geolocation=()'});next();});
app.use(express.json({ limit: '64kb' }));

app.get('/api/health', (req, res) => {
  res.json({
    ok: true,
    supabase: Boolean(supabase),
    stripe: Boolean(stripe),
    generation: cloudflareReady ? CF_MODEL : 'queued (Cloudflare not configured)',
    generationProvider: 'cloudflare',
    cloudflareConfigured: cloudflareReady,
    packSize: PACK_SIZE,
    demoMode: !supabase || !stripe || !cloudflareReady,
    emailDelivery: Boolean(process.env.RESEND_API_KEY && process.env.EMAIL_FROM),
    priceCents: PRICE_CENTS,
  });
});

app.post('/api/orders', rateLimit(10, 60_000), async (req, res) => {
  const { email, style = 'corporate', background = 'studio gray', outfit = 'business suit' } = req.body || {};
  if (!email || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({ error: 'A valid email is required.' });
  }
  if (!ALLOWED.style.includes(style) || !ALLOWED.background.includes(background) || !ALLOWED.outfit.includes(outfit)) {
    return res.status(400).json({ error: 'Invalid style, background or outfit.' });
  }
  const order = {
    id: crypto.randomUUID(),
    email,
    style,
    background,
    outfit,
    status: 'created',
    amount_cents: PRICE_CENTS,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };
  try {
    await saveOrder(order);
    res.status(201).json({ order });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not create order.' });
  }
});

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024, files: 12, fields: 5 },
  fileFilter: (req, file, cb) => {
    if (/^image\/(jpeg|png|webp|heic)$/.test(file.mimetype)) cb(null, true);
    else cb(new Error('Only JPG, PNG, WebP or HEIC images are allowed.'));
  },
});

app.post('/api/orders/:id/uploads', rateLimit(10, 60_000), upload.array('selfies', 12), async (req, res) => {
  const order = await getOrder(req.params.id);
  if (!order) return res.status(404).json({ error: 'Order not found.' });
  if (['paid','generating','ready','queued_for_generation'].includes(order.status)) {
    return res.status(409).json({ error: 'Photos cannot be changed after payment.' });
  }
  const files = req.files || [];
  const magicOk = (b) => (b[0]===0xff&&b[1]===0xd8) || (b[0]===0x89&&b[1]===0x50&&b[2]===0x4e&&b[3]===0x47) ||
    (b.toString('ascii',0,4)==='RIFF'&&b.toString('ascii',8,12)==='WEBP') ||
    ['ftypheic','ftypheix','ftypmif1','ftypmsf1'].includes(b.toString('ascii',4,12));
  if (files.some((f)=>!magicOk(f.buffer))) return res.status(400).json({ error: 'One file is not a valid JPG, PNG, WebP or HEIC image.' });
  if (files.length < 3) return res.status(400).json({ error: 'Upload at least 3 selfies.' });
  if (files.length > 12) return res.status(400).json({ error: 'Upload at most 12 selfies.' });
  try {
    const paths = [];
    for (const [i, file] of files.entries()) {
      const ext = { 'image/jpeg':'.jpg','image/png':'.png','image/webp':'.webp','image/heic':'.heic' }[file.mimetype] || '.jpg';
      const storagePath = `${order.id}/${i + 1}${ext}`;
      if (supabase) {
        const { error } = await supabase.storage.from('selfies')
          .upload(storagePath, file.buffer, { contentType: file.mimetype, upsert: true });
        if (error) throw error;
        await supabase.from('uploads').insert({ order_id: order.id, storage_path: storagePath });
      }
      paths.push(storagePath);
    }
    await updateOrder(order.id, { status: 'uploaded', upload_paths: paths });
    res.json({ ok: true, uploaded: paths.length, demoMode: !supabase });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Upload failed. Please try again.' });
  }
});

app.post('/api/orders/:id/checkout', rateLimit(5, 60_000), async (req, res) => {
  const order = await getOrder(req.params.id);
  if (!order) return res.status(404).json({ error: 'Order not found.' });
  if (!order.upload_paths || order.upload_paths.length < 3) {
    return res.status(400).json({ error: 'Upload at least 3 selfies before checkout.' });
  }
  if (['paid', 'generating', 'ready'].includes(order.status)) {
    return res.status(409).json({ error: 'This order has already been paid.' });
  }
  const adminCode = req.body?.adminCode;
  if (adminCode != null && adminCode !== '') {
    if (!isAdminCode(adminCode)) return res.status(403).json({ error: 'Invalid admin code.' });
    // Skip Stripe: mark paid/admin (stripe_session_id marker enables retry/poll), generate free.
    try {
      const paid = await updateOrder(order.id, { status: 'paid', amount_cents: 0, stripe_session_id: 'admin' });
      // Fire generation without blocking the redirect; status page polls.
      triggerGeneration(paid).catch(async (err) => {
        console.error('[admin] generation trigger failed', err);
        await updateOrder(order.id, { status: 'queued_for_generation', error: String(err.message || err) }).catch(() => {});
      });
      return res.json({ url: `${APP_URL}/?order=${order.id}&admin=1`, admin: true });
    } catch (err) {
      console.error('[admin] checkout failed', err);
      return res.status(500).json({ error: 'Could not start admin checkout.' });
    }
  }
  if (!stripe) {
    // Demo mode: skip payment, queue generation, send user to the status page.
    await updateOrder(order.id, { status: 'queued_for_generation' });
    return res.json({ url: `${APP_URL}/?order=${order.id}&demo=1`, demoMode: true });
  }
  try {
    const session = await stripe.checkout.sessions.create({
      mode: 'payment',
      customer_email: order.email,
      line_items: [{
        quantity: 1,
        price_data: {
          currency: 'usd',
          unit_amount: PRICE_CENTS,
          product_data: {
            name: 'HeadshotProMax — Professional Headshot Pack',
            description: 'AI-generated professional headshots from your selfies',
          },
        },
      }],
      metadata: { order_id: order.id },
      success_url: `${APP_URL}/?order=${order.id}&paid=1`,
      cancel_url: `${APP_URL}/?order=${order.id}&canceled=1`,
    });
    await updateOrder(order.id, { status: 'checkout_started', stripe_session_id: session.id });
    res.json({ url: session.url });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not start checkout.' });
  }
});

app.post('/api/orders/:id/retry', rateLimit(3, 60_000), async (req, res) => {
  const order = await getOrder(req.params.id);
  if (!order) return res.status(404).json({ error: 'Order not found.' });
  if (order.status !== 'failed' || !order.stripe_session_id) return res.status(409).json({ error: 'Only a failed paid order can be retried.' });
  try { const o = await triggerGeneration({ ...order, status: 'paid', result_paths: [] }); res.json({ status: o.status }); }
  catch(e){ console.error('[retry]',e); res.status(500).json({ error: 'Retry failed. Please contact support.' }); }
});

app.get('/api/orders/:id', rateLimit(120, 60_000), async (req, res) => {
  let order = await getOrder(req.params.id);
  if (!order) return res.status(404).json({ error: 'Order not found.' });
  try {
    // Orders queued before Cloudflare was configured start once it is.
    if (order.status === 'queued_for_generation' && cloudflareReady && order.stripe_session_id && !polling.has(order.id)) {
      polling.add(order.id);
      try { order = await triggerGeneration(order); } finally { polling.delete(order.id); } }
  } catch (err) { console.error('[poll]', err); }

  let results = [];
  if (order.status === 'ready' && supabase && order.result_paths?.length) {
    for (const p of order.result_paths) {
      const { data } = await supabase.storage.from('results').createSignedUrl(p, 3600);
      if (data?.signedUrl) results.push({ path: p, url: data.signedUrl });
    }
  }
  res.json({
    order: {
      id: order.id,
      email: maskEmail(order.email),
      style: order.style,
      background: order.background,
      outfit: order.outfit,
      status: order.status,
      amount_cents: order.amount_cents,
      created_at: order.created_at,
    },
    results,
    generationConfigured: cloudflareReady,
  });
});

app.use('/api', (req,res)=>res.status(404).json({error:'Not found.'}));
// Serve built frontend (Render single service)
const dist = path.join(__dirname, '..', 'dist');
if (fs.existsSync(dist)) {
  app.use(express.static(dist));
  app.get('*', (req, res) => res.sendFile(path.join(dist, 'index.html')));
}

app.use((err, req, res, next) => {
  console.error(err);
  res.status(400).json({ error: err.message || 'Bad request.' });
});

if (process.argv[1] === fileURLToPath(import.meta.url)) app.listen(PORT, () => {
  console.log(`HeadshotProMax server on :${PORT} (supabase=${Boolean(supabase)}, stripe=${Boolean(stripe)}, generation=${cloudflareReady ? 'cloudflare' : 'queued'})`);
});
