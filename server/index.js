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
const demoLogs = []; // generation events in demo mode (no Supabase)
// Admin is enforced server-side only; the frontend merely shows/hides links.
const ADMIN_EMAIL = 'alparslanyigitcan@gmail.com';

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
// ---------- Auth (Supabase JWT) + generation logs ----------
async function getAuthUser(req) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) return null;
  if (!supabase) return null;
  try {
    const { data, error } = await supabase.auth.getUser(token);
    if (error || !data?.user) return null;
    return data.user;
  } catch { return null; }
}
async function optionalAuth(req, res, next) {
  req.user = await getAuthUser(req).catch(() => null);
  next();
}
async function requireAuth(req, res, next) {
  const user = await getAuthUser(req);
  if (!user?.email) return res.status(401).json({ error: 'Please log in to create your headshots.' });
  req.user = user; next();
}
async function requireAdmin(req, res, next) {
  const header = req.headers.authorization || '';
  if (!header.startsWith('Bearer ') || header.length < 20) {
    return res.status(401).json({ error: 'Login required.' });
  }
  if (!supabase) return res.status(503).json({ error: 'Auth is not configured on the server.' });
  const user = await getAuthUser(req);
  if (!user) return res.status(401).json({ error: 'Invalid or expired session. Please log in again.' });
  if ((user.email || '').trim().toLowerCase() !== ADMIN_EMAIL) {
    return res.status(403).json({ error: 'Admin access only.' });
  }
  req.user = user;
  next();
}
// Best-effort event log: never breaks the order flow, and tolerates the
// generation_logs table not existing yet (schema.sql not re-run).
async function logEvent(orderId, event, detail = '') {
  const row = { order_id: orderId || null, event, detail: String(detail || '').slice(0, 500),
    created_at: new Date().toISOString() };
  demoLogs.unshift(row); if (demoLogs.length > 500) demoLogs.length = 500;
  console.log(`[log] ${event} order=${orderId || '-'} ${row.detail}`);
  if (!supabase) return;
  try {
    const { error } = await supabase.from('generation_logs').insert(row);
    if (error) console.error('[log] insert failed (table missing?)', error.message);
  } catch (e) { console.error('[log] insert failed', e.message); }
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

// Live orders table (2026-12-21) predates this app's schema: it has no
// style/background/outfit columns, package_id is NOT NULL with no default,
// and orders_status_check only allows pending/paid/failed/refunded.
// Map internal fields into metadata + a DB-legal status so order creation
// works on that table; schema.sql also fixes the table canonically.
const DB_STATUS = { created: 'pending', uploaded: 'pending', checkout_started: 'pending',
  paid: 'paid', queued_for_generation: 'paid', generating: 'paid', ready: 'paid', failed: 'failed' };
// stripe_session_id has a UNIQUE constraint on the live orders table, so
// non-Stripe checkout markers must be unique per order ('admin:<orderId>',
// 'demo:<orderId>'), never a bare shared value like 'admin' — the second
// admin order violated orders_stripe_session_id_key (2026-12-21).
const isAdminMarker = (v) => v === 'admin' || String(v || '').startsWith('admin:');
function hydrateOrder(row) {
  if (!row) return row;
  const meta = row.metadata || {};
  return { ...row,
    style: row.style || meta.style || 'corporate',
    background: row.background || meta.background || 'studio gray',
    outfit: row.outfit || meta.outfit || 'business suit',
    checkout_kind: meta.checkout_kind || (isAdminMarker(row.stripe_session_id) ? 'admin' : null),
    status: meta.app_status || row.status };
}
function toDbOrder(order) {
  const payload = { ...order };
  delete payload.checkout_kind;
  payload.metadata = { ...(order.metadata || {}),
    style: order.style, background: order.background, outfit: order.outfit,
    ...(order.checkout_kind ? { checkout_kind: order.checkout_kind } : {}),
    app_status: order.status };
  // Normalize any legacy bare marker to a per-order unique value.
  if (['admin', 'demo', 'promo'].includes(payload.stripe_session_id)) {
    payload.stripe_session_id = `${payload.stripe_session_id}:${payload.id}`;
  }
  if (!payload.package_id) payload.package_id = 'headshot-pack-8';
  if (payload.credits == null) payload.credits = PACK_SIZE;
  if (!payload.currency) payload.currency = 'usd';
  payload.status = DB_STATUS[order.status] || order.status;
  return payload;
}

async function saveOrder(order) {
  if (!supabase) { demoOrders.set(order.id, order); return order; }
  let payload = toDbOrder(order);
  for (let attempt = 0; attempt < 8; attempt++) {
    const { data, error } = await supabase.from('orders').upsert(payload).select().single();
    if (!error) return hydrateOrder(data);
    console.error('[orders] save failed:', error.code || '', error.message, error.details || '', error.hint || '');
    // Resilient to schema drift: drop the offending column and retry so
    // order creation never breaks (e.g. style missing on the live table).
    const m = /column '?([a-z_]+)'?|Could not find the '([a-z_]+)' column/i.exec(error.message || '');
    const col = m && (m[1] || m[2]);
    if (error.code === '23505' && /stripe_session_id/.test(`${error.message} ${error.details || ''}`)) {
      // Unique violation on the checkout marker: make it unique per order
      // (then per attempt) and retry instead of failing checkout.
      const base = String(payload.stripe_session_id || 'marker').split(':')[0];
      payload.stripe_session_id = payload.stripe_session_id === `${base}:${payload.id}`
        ? `${base}:${payload.id}:${crypto.randomUUID().slice(0, 8)}`
        : `${base}:${payload.id}`;
      continue;
    }
    if (error.code === '23514' && payload.status !== 'pending') { payload.status = 'pending'; continue; }
    if (error.code === '23502' && col === 'package_id') { payload.package_id = 'headshot-pack-8'; continue; }
    if (col && col in payload && col !== 'id') { delete payload[col]; continue; }
    throw error;
  }
  throw new Error('Could not save order after schema-drift retries.');
}

async function getOrder(id) {
  if (!supabase) return demoOrders.get(id) || null;
  const { data, error } = await supabase.from('orders').select('*').eq('id', id).single();
  if (error) return null;
  return hydrateOrder(data);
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

export function buildCloudflareForm({ prompt, imageBuffer, imageBuffers, seed, guidance }) {
  const form = new FormData();
  form.append('prompt', prompt);
  const buffers = (imageBuffers && imageBuffers.length ? imageBuffers : [imageBuffer]).slice(0, 4);
  buffers.forEach((buf, idx) => {
    form.append(`input_image_${idx}`, new Blob([buf], { type: 'image/jpeg' }), `selfie-${idx}.jpg`);
  });
  form.append('width', '1024'); form.append('height', '1280'); // 4:5 portrait
  if (seed != null) form.append('seed', String(seed));
  if (guidance != null) form.append('guidance', String(guidance));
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

async function generateOne(order, selfieBuffers, i, backgrounds) {
  const refs = Array.isArray(selfieBuffers) ? selfieBuffers.slice(0, 4) : [selfieBuffers];
  const smallRefs = [];
  for (const buf of refs) {
    smallRefs.push(await sharp(buf).rotate()
      .resize(511, 511, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 90 }).toBuffer());
  }
  const bg = backgrounds[i % backgrounds.length];
  // Edit-only prompt: identity preservation beats style. Lower guidance (2.5)
  // keeps the model closer to the reference selfies instead of inventing a
  // new, beautified person.
  const prompt = `Edit the reference photos into a professional headshot. This is a photo edit of the exact same person, not a new person and not a lookalike. Preserve their identity exactly: same face shape, eyes, eyebrows, nose, mouth, ears, jawline, beard shape, beard color and density, hairline, hairstyle, hair color, skin tone, skin texture, age and body build. Keep the same head angle and a natural expression. Do not beautify, do not slim the face or body, do not smooth or airbrush the skin, do not change the age, do not make them look like a model or a different individual. Change ONLY these three things: replace the background with a ${BG_PROMPT[bg] || BG_PROMPT['studio gray']}, replace the outfit with a ${order.outfit}, and use soft, even studio lighting. ${order.style} style, head and shoulders portrait, photorealistic, natural skin texture, sharp focus.`;
  const form = buildCloudflareForm({ prompt, imageBuffers: smallRefs, seed: 1000 + i, guidance: 2.5 });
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
    await logEvent(order.id, 'generation_queued', 'Cloudflare not configured');
    return updateOrder(order.id, { status: 'queued_for_generation' });
  }
  if (!supabase) throw new Error('Supabase is required for generation (selfie storage).');
  await logEvent(order.id, 'generation_started', `${PACK_SIZE} headshots, ${order.style}/${order.background}/${order.outfit}`);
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
      const img = await generateOne(order, selfies.slice(0, 4), i, backgrounds);
      const filePath = `${order.id}/headshot-${resultPaths.length + 1}.png`;
      const { error } = await supabase.storage.from('results')
        .upload(filePath, img, { contentType: 'image/png', upsert: true });
      if (error) throw error;
      await supabase.from('results').insert({ order_id: order.id, storage_path: filePath });
      resultPaths.push(filePath);
    } catch (e) { console.error('[generation]', i, e.message); errors.push(e.message); }
  }
  if (!resultPaths.length) {
    await logEvent(order.id, 'generation_failed', errors[0] || 'no results');
    // Quota/failure: no paid fallback. Failed status exposes the retry button.
    return updateOrder(order.id, { status: 'failed',
      error: `Generation failed (free daily quota may be exhausted). Please retry later. ${errors[0] || ''}`.slice(0,500) });
  }
  await logEvent(order.id, errors.length ? 'generation_partial' : 'generation_succeeded',
    `${resultPaths.length}/${PACK_SIZE} headshots delivered`);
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
        await logEvent(orderId, 'paid', `Stripe checkout completed, ${session.amount_total ?? existing.amount_cents} cents`);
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

app.get('/api/config', rateLimit(60, 60_000), (req, res) => {
  res.json({
    supabaseUrl: process.env.SUPABASE_URL || null,
    supabaseAnonKey: process.env.SUPABASE_ANON_KEY || process.env.VITE_SUPABASE_ANON_KEY || null,
  });
});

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
    authConfigured: Boolean(supabase),
    priceCents: PRICE_CENTS,
  });
});

app.post('/api/orders', rateLimit(10, 60_000), requireAuth, async (req, res) => {
  const { style = 'corporate', background = 'studio gray', outfit = 'business suit' } = req.body || {};
  // Logged-in orders are linked to the account and use the account email.
  const email = req.user.email; // account email only; no email field in UI
  if (!email || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({ error: 'A valid email is required.' });
  }
  if (!ALLOWED.style.includes(style) || !ALLOWED.background.includes(background) || !ALLOWED.outfit.includes(outfit)) {
    return res.status(400).json({ error: 'Invalid style, background or outfit.' });
  }
  const order = {
    id: crypto.randomUUID(),
    email,
    user_id: req.user?.id || null,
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
    await logEvent(order.id, 'order_created', `${email} ${style}/${background}/${outfit}${req.user ? ' (logged in)' : ''}`);
    res.status(201).json({ order: { ...order, email: maskEmail(order.email) } });
  } catch (err) {
    console.error('[orders] create failed:', err.code || '', err.message, err.details || '', err.hint || '');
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
    await logEvent(order.id, 'uploaded', `${paths.length} selfies`);
    res.json({ ok: true, uploaded: paths.length, demoMode: !supabase });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Upload failed. Please try again.' });
  }
});

app.post('/api/orders/:id/checkout', rateLimit(5, 60_000), optionalAuth, async (req, res) => {
  const order = await getOrder(req.params.id);
  if (!order) return res.status(404).json({ error: 'Order not found.' });
  if (!order.upload_paths || order.upload_paths.length < 3) {
    return res.status(400).json({ error: 'Upload at least 3 selfies before checkout.' });
  }
  if (['paid', 'generating', 'ready'].includes(order.status)) {
    return res.status(409).json({ error: 'This order has already been paid.' });
  }
  const isAdmin = (req.user?.email || '').trim().toLowerCase() === ADMIN_EMAIL;
  if (isAdmin) {
    // Admin free: skip Stripe, mark paid/admin, generate free.
    try {
      await logEvent(order.id, 'admin_checkout', 'Admin account, free generation');
      const paid = await updateOrder(order.id, { status: 'paid', amount_cents: 0, checkout_kind: 'admin', stripe_session_id: `admin:${order.id}` });
      triggerGeneration(paid).catch(async (err) => {
        console.error('[admin] generation trigger failed', err);
        await updateOrder(order.id, { status: 'queued_for_generation', error: String(err.message || err) }).catch(() => {});
      });
      return res.json({ url: `${APP_URL}/?order=${order.id}&admin=1`, admin: true });
    } catch (err) {
      console.error('[admin] checkout failed', err);
      return res.status(500).json({ error: 'Could not start checkout.' });
    }
  }
  if (!stripe) {
    // Demo mode: skip payment, queue generation, send user to the status page.
    try {
      await logEvent(order.id, 'checkout_started', 'Demo mode, payment simulated');
      await updateOrder(order.id, { status: 'queued_for_generation', checkout_kind: 'demo', stripe_session_id: `demo:${order.id}` });
      return res.json({ url: `${APP_URL}/?order=${order.id}&demo=1`, demoMode: true });
    } catch (err) {
      console.error('[demo] checkout failed', err);
      return res.status(500).json({ error: 'Could not start checkout.' });
    }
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
    await logEvent(order.id, 'checkout_started', `Stripe session created, ${PRICE_CENTS} cents`);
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
  await logEvent(order.id, 'retry_requested', 'Customer retried failed generation');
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

// ---------- My creations (own orders only) ----------
app.get('/api/my/orders', rateLimit(60, 60_000), requireAuth, async (req, res) => {
  try {
    let orders = [];
    if (supabase) {
      const { data, error } = await supabase.from('orders').select('*')
        .or(`user_id.eq.${req.user.id},email.eq.${req.user.email}`)
        .order('created_at', { ascending: false }).limit(100);
      if (error) throw error;
      orders = (data || []).map(hydrateOrder);
    } else {
      orders = [...demoOrders.values()].filter((o) => o.user_id === req.user.id || o.email === req.user.email)
        .sort((a,b)=>String(b.created_at).localeCompare(String(a.created_at)));
    }
    const out = [];
    for (const o of orders) {
      let results = [];
      if (supabase && o.result_paths?.length) {
        for (const path of o.result_paths) {
          const { data } = await supabase.storage.from('results').createSignedUrl(path, 3600);
          if (data?.signedUrl) results.push({ path, url: data.signedUrl });
        }
      }
      out.push({ id: o.id, email: o.email, status: o.status, style: o.style,
        background: o.background, outfit: o.outfit, amount_cents: o.amount_cents,
        uploads: o.upload_paths?.length || 0, results,
        created_at: o.created_at, updated_at: o.updated_at });
    }
    res.json({ orders: out });
  } catch (err) {
    console.error('[my/orders]', err.code || '', err.message);
    res.status(500).json({ error: 'Could not load your creations.' });
  }
});

// ---------- Admin logs (admin email only, enforced above) ----------
app.get('/api/admin/logs', rateLimit(30, 60_000), requireAdmin, async (req, res) => {
  try {
    let orders = [];
    let events = demoLogs.slice(0, 200);
    if (supabase) {
      const { data, error } = await supabase.from('orders').select('*')
        .order('created_at', { ascending: false }).limit(100);
      if (error) throw error;
      orders = (data || []).map(hydrateOrder);
      const logs = await supabase.from('generation_logs').select('*')
        .order('created_at', { ascending: false }).limit(200);
      // Table may not exist until schema.sql is re-run; fall back to in-memory.
      if (!logs.error && logs.data?.length) events = logs.data;
    } else {
      orders = [...demoOrders.values()].sort((a,b)=>String(b.created_at).localeCompare(String(a.created_at))).slice(0,100);
    }
    res.json({
      orders: orders.map((o) => ({
        id: o.id, email: o.email, user_id: o.user_id || null, status: o.status,
        style: o.style, background: o.background, outfit: o.outfit,
        amount_cents: o.amount_cents,
        admin: o.checkout_kind === 'admin' || isAdminMarker(o.stripe_session_id),
        paid: ['paid','generating','ready','queued_for_generation'].includes(o.status) && Boolean(o.stripe_session_id),
        uploads: o.upload_paths?.length || 0, results: o.result_paths?.length || 0,
        error: o.error || null, created_at: o.created_at, updated_at: o.updated_at,
      })),
      events: events.map((e) => ({ id: e.id || null, order_id: e.order_id, event: e.event,
        detail: e.detail, created_at: e.created_at })),
    });
  } catch (err) {
    console.error('[admin]', err);
    res.status(500).json({ error: 'Could not load logs.' });
  }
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
