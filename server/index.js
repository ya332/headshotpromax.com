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
const PORT = process.env.PORT || 3001;
const APP_URL = (process.env.APP_URL || `http://localhost:${PORT}`).replace(/\/$/, '');
const PRICE_CENTS = Number(process.env.PRICE_CENTS || 2000);

const supabase = process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY
  ? createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY)
  : null;
const stripe = process.env.STRIPE_SECRET_KEY ? new Stripe(process.env.STRIPE_SECRET_KEY) : null;
const replicateReady = Boolean(process.env.REPLICATE_API_TOKEN && process.env.REPLICATE_MODEL_VERSION);

// In-memory fallback so the app runs in demo mode before keys are configured.
// Orders here vanish on restart; production must set Supabase env vars.
const demoOrders = new Map();

const STATUSES = ['created', 'uploaded', 'checkout_started', 'paid', 'queued_for_generation', 'generating', 'ready', 'failed'];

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
async function triggerGeneration(order) {
  if (!replicateReady) {
    console.log(`[generation] Order ${order.id} paid; Replicate not configured -> queued_for_generation`);
    return updateOrder(order.id, { status: 'queued_for_generation' });
  }
  // First uploaded selfie as the reference image (signed URL for Replicate to fetch).
  let imageUrl = null;
  if (supabase) {
    const { data: files } = await supabase.storage.from('selfies').list(order.id);
    if (files?.length) {
      const { data } = await supabase.storage.from('selfies')
        .createSignedUrl(`${order.id}/${files[0].name}`, 3600);
      imageUrl = data?.signedUrl;
    }
  }
  const prompt = `Professional corporate headshot portrait, ${order.style} style, ${order.background} background, wearing ${order.outfit}, studio lighting, sharp focus, photorealistic`;
  const res = await fetch('https://api.replicate.com/v1/predictions', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${process.env.REPLICATE_API_TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      version: process.env.REPLICATE_MODEL_VERSION,
      input: { prompt, ...(imageUrl ? { image: imageUrl } : {}), num_outputs: 8 },
    }),
  });
  if (!res.ok) throw new Error(`Replicate error ${res.status}: ${await res.text()}`);
  const prediction = await res.json();
  return updateOrder(order.id, { status: 'generating', provider_prediction_id: prediction.id });
}

async function pollGeneration(order) {
  if (order.status !== 'generating' || !order.provider_prediction_id || !replicateReady) return order;
  const res = await fetch(`https://api.replicate.com/v1/predictions/${order.provider_prediction_id}`, {
    headers: { Authorization: `Bearer ${process.env.REPLICATE_API_TOKEN}` },
  });
  if (!res.ok) return order;
  const prediction = await res.json();
  if (prediction.status === 'failed' || prediction.status === 'canceled') {
    return updateOrder(order.id, { status: 'failed', error: prediction.error || 'Generation failed' });
  }
  if (prediction.status !== 'succeeded') return order;

  const outputs = Array.isArray(prediction.output) ? prediction.output : [prediction.output].filter(Boolean);
  const resultPaths = [];
  for (let i = 0; i < outputs.length; i++) {
    const img = await fetch(outputs[i]);
    const buf = Buffer.from(await img.arrayBuffer());
    const filePath = `${order.id}/headshot-${i + 1}.png`;
    if (supabase) {
      const { error } = await supabase.storage.from('results')
        .upload(filePath, buf, { contentType: 'image/png', upsert: true });
      if (error) throw error;
      await supabase.from('results').insert({ order_id: order.id, storage_path: filePath });
    }
    resultPaths.push(filePath);
  }
  return updateOrder(order.id, { status: 'ready', result_paths: resultPaths });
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

app.use(express.json({ limit: '1mb' }));

app.get('/api/health', (req, res) => {
  res.json({
    ok: true,
    supabase: Boolean(supabase),
    stripe: Boolean(stripe),
    generation: replicateReady ? 'replicate' : 'queued (Replicate not configured)',
    demoMode: !supabase || !stripe,
    priceCents: PRICE_CENTS,
  });
});

app.post('/api/orders', async (req, res) => {
  const { email, style = 'corporate', background = 'studio gray', outfit = 'business suit' } = req.body || {};
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({ error: 'A valid email is required.' });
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
  limits: { fileSize: 15 * 1024 * 1024, files: 12 },
  fileFilter: (req, file, cb) => {
    if (/^image\/(jpeg|png|webp|heic)$/.test(file.mimetype)) cb(null, true);
    else cb(new Error('Only JPG, PNG, WebP or HEIC images are allowed.'));
  },
});

app.post('/api/orders/:id/uploads', upload.array('selfies', 12), async (req, res) => {
  const order = await getOrder(req.params.id);
  if (!order) return res.status(404).json({ error: 'Order not found.' });
  const files = req.files || [];
  if (files.length < 6) return res.status(400).json({ error: 'Upload at least 6 selfies.' });
  if (files.length > 12) return res.status(400).json({ error: 'Upload at most 12 selfies.' });
  try {
    const paths = [];
    for (const [i, file] of files.entries()) {
      const ext = (path.extname(file.originalname) || '.jpg').toLowerCase();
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

app.post('/api/orders/:id/checkout', async (req, res) => {
  const order = await getOrder(req.params.id);
  if (!order) return res.status(404).json({ error: 'Order not found.' });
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

app.get('/api/orders/:id', async (req, res) => {
  let order = await getOrder(req.params.id);
  if (!order) return res.status(404).json({ error: 'Order not found.' });
  try { order = await pollGeneration(order); } catch (err) { console.error('[poll]', err); }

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
      email: order.email,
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
