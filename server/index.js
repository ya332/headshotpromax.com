import 'dotenv/config';
import express from 'express';
import multer from 'multer';
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import Stripe from 'stripe';
import { createClient } from '@supabase/supabase-js';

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
// Purpose-built FLUX Kontext headshot app on Replicate. It takes one selfie
// (input_image) plus background/aspect_ratio, so a pack is several runs
// across the customer's selfies and background variations. Only a token is
// required; REPLICATE_MODEL overrides the model, REPLICATE_MODEL_VERSION
// pins a specific version hash if ever needed.
const REPLICATE_MODEL = process.env.REPLICATE_MODEL || 'flux-kontext-apps/professional-headshot';
const PACK_SIZE = Math.min(12, Math.max(1, Number(process.env.PACK_SIZE || 8)));
const replicateReady = Boolean(process.env.REPLICATE_API_TOKEN);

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

// ---------- AI generation provider abstraction ----------
// Map the site's background labels to the model's allowed values:
// neutral | white | black | grey | office
const BACKGROUND_MAP = {
  'studio gray': 'grey',
  'soft white': 'white',
  'office blur': 'office',
  'outdoor city': 'office',
  'warm beige': 'neutral',
};
const BACKGROUND_VARIATIONS = ['grey', 'white', 'office', 'neutral', 'black'];

async function createPrediction(input) {
  const version = process.env.REPLICATE_MODEL_VERSION;
  const url = version
    ? 'https://api.replicate.com/v1/predictions'
    : `https://api.replicate.com/v1/models/${REPLICATE_MODEL}/predictions`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${process.env.REPLICATE_API_TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(version ? { version, input } : { input }),
  });
  if (!res.ok) throw new Error(`Replicate error ${res.status}: ${await res.text()}`);
  return res.json();
}

function parsePredictionIds(order) {
  if (!order.provider_prediction_id) return [];
  try {
    const parsed = JSON.parse(order.provider_prediction_id);
    return Array.isArray(parsed) ? parsed : [order.provider_prediction_id];
  } catch {
    return [order.provider_prediction_id]; // legacy single-id orders
  }
}

async function triggerGeneration(order) {
  // Idempotent: Stripe may deliver the webhook more than once.
  if (['generating', 'ready'].includes(order.status) && parsePredictionIds(order).length) return order;
  if (!replicateReady) {
    console.log(`[generation] Order ${order.id} paid; Replicate not configured -> queued_for_generation`);
    return updateOrder(order.id, { status: 'queued_for_generation' });
  }
  if (!supabase) throw new Error('Supabase is required for generation (selfie storage).');

  const { data: files } = await supabase.storage.from('selfies').list(order.id);
  const selfiePaths = (files || []).map((f) => `${order.id}/${f.name}`).sort();
  if (!selfiePaths.length) throw new Error('No uploaded selfies found for this order.');

  const chosen = BACKGROUND_MAP[order.background] || 'grey';
  const backgrounds = [chosen, ...BACKGROUND_VARIATIONS.filter((b) => b !== chosen)];
  const predictionIds = [];
  for (let i = 0; i < PACK_SIZE; i++) {
    const { data } = await supabase.storage.from('selfies')
      .createSignedUrl(selfiePaths[i % selfiePaths.length], 3600);
    if (!data?.signedUrl) throw new Error('Could not sign a selfie URL for generation.');
    const prediction = await createPrediction({
      input_image: data.signedUrl,
      background: backgrounds[i % backgrounds.length],
      aspect_ratio: '4:5',
      gender: 'none',
    });
    predictionIds.push(prediction.id);
  }
  return updateOrder(order.id, {
    status: 'generating',
    provider_prediction_id: JSON.stringify(predictionIds),
    error: null,
  });
}

async function pollGeneration(order) {
  const predictionIds = parsePredictionIds(order);
  if (order.status !== 'generating' || !predictionIds.length || !replicateReady) return order;
  if (order.result_paths?.length) return order; // already copied to storage

  const predictions = [];
  for (const id of predictionIds) {
    const res = await fetch(`https://api.replicate.com/v1/predictions/${id}`, {
      headers: { Authorization: `Bearer ${process.env.REPLICATE_API_TOKEN}` },
    });
    if (!res.ok) return order; // transient; next poll retries
    predictions.push(await res.json());
  }
  if (predictions.some((p) => !['succeeded', 'failed', 'canceled'].includes(p.status))) return order;

  const succeeded = predictions.filter((p) => p.status === 'succeeded');
  if (!succeeded.length) {
    return updateOrder(order.id, {
      status: 'failed',
      error: predictions.find((p) => p.error)?.error || 'Generation failed',
    });
  }

  const resultPaths = [];
  for (const [i, prediction] of succeeded.entries()) {
    const outputs = Array.isArray(prediction.output) ? prediction.output : [prediction.output].filter(Boolean);
    for (const outputUrl of outputs) {
      const img = await fetch(outputUrl);
      if (!img.ok) throw new Error(`Could not download generated image (${img.status}).`);
      const buf = Buffer.from(await img.arrayBuffer());
      const filePath = `${order.id}/headshot-${resultPaths.length + 1}.png`;
      const { error } = await supabase.storage.from('results')
        .upload(filePath, buf, { contentType: 'image/png', upsert: true });
      if (error) throw error;
      await supabase.from('results').insert({ order_id: order.id, storage_path: filePath });
      resultPaths.push(filePath);
    }
  }
  // Partial success still delivers a pack; note failures without failing the order.
  const failedCount = predictions.length - succeeded.length;
  const readyOrder = await updateOrder(order.id, {
    status: 'ready',
    result_paths: resultPaths,
    error: failedCount ? `${failedCount} of ${predictions.length} generations failed; delivered ${resultPaths.length}.` : null,
  });
  await sendReadyEmail(readyOrder);
  return readyOrder;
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
    generation: replicateReady ? REPLICATE_MODEL : 'queued (Replicate not configured)',
    packSize: PACK_SIZE,
    demoMode: !supabase || !stripe || !replicateReady,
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
  if (files.length < 6) return res.status(400).json({ error: 'Upload at least 6 selfies.' });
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

app.post('/api/orders/:id/checkout', rateLimit(10, 60_000), async (req, res) => {
  const order = await getOrder(req.params.id);
  if (!order) return res.status(404).json({ error: 'Order not found.' });
  if (!order.upload_paths || order.upload_paths.length < 6) {
    return res.status(400).json({ error: 'Upload at least 6 selfies before checkout.' });
  }
  if (['paid', 'generating', 'ready'].includes(order.status)) {
    return res.status(409).json({ error: 'This order has already been paid.' });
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
  try { const o = await triggerGeneration({ ...order, status: 'paid', provider_prediction_id: null }); res.json({ status: o.status }); }
  catch(e){ console.error('[retry]',e); res.status(500).json({ error: 'Retry failed. Please contact support.' }); }
});

app.get('/api/orders/:id', rateLimit(120, 60_000), async (req, res) => {
  let order = await getOrder(req.params.id);
  if (!order) return res.status(404).json({ error: 'Order not found.' });
  try {
    // Orders queued before Replicate was configured start once it is.
    if (order.status === 'queued_for_generation' && replicateReady && order.stripe_session_id) order = await triggerGeneration(order);
    if (!polling.has(order.id)) { polling.add(order.id);
      try { order = await pollGeneration(order); }
      finally { polling.delete(order.id); } }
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
    generationConfigured: replicateReady,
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

app.listen(PORT, () => {
  console.log(`HeadshotProMax server on :${PORT} (supabase=${Boolean(supabase)}, stripe=${Boolean(stripe)}, generation=${replicateReady ? 'replicate' : 'queued'})`);
});
