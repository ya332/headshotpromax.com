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
import { STYLE_IMAGES } from '../src/styleImages.js';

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
// Modal LoRA pipeline (modal_app/): per-customer DreamBooth LoRA training on
// an L4 GPU — the identity-accurate path. When configured it is preferred;
// Cloudflare free FLUX remains the fallback. MODAL_ENDPOINT_URL is the
// deployed `submit` web endpoint; MODAL_WEBHOOK_SECRET is the shared secret
// sent both ways. MODAL_TOKEN_ID/SECRET are optional Modal proxy-auth
// headers, only needed if the endpoint is deployed with proxy auth on.
const modalReady = Boolean(process.env.MODAL_ENDPOINT_URL && process.env.MODAL_WEBHOOK_SECRET);
// Kaggle LoRA pipeline (kaggle_app/): free T4 GPU kernels pushed per order
// via the Kaggle API. Preferred after Modal, before Cloudflare fallback.
const kaggleReady = Boolean(process.env.KAGGLE_USERNAME &&
  (process.env.KAGGLE_API_TOKEN || process.env.KAGGLE_KEY) &&
  (process.env.KAGGLE_WEBHOOK_SECRET || process.env.MODAL_WEBHOOK_SECRET));
const generationReady = modalReady || kaggleReady || cloudflareReady;
const generationProvider = modalReady ? 'modal' : kaggleReady ? 'kaggle' : cloudflareReady ? 'cloudflare' : 'none';

// In-memory fallback so the app runs in demo mode before keys are configured.
// Orders here vanish on restart; production must set Supabase env vars.
const demoOrders = new Map();
const demoLogs = []; // generation events in demo mode (no Supabase)
const demoTickets = []; // support tickets fallback (no Supabase / table not created yet)
// Admin is enforced server-side only; the frontend merely shows/hides links.
const ADMIN_EMAIL = 'alparslanyigitcan@gmail.com';
const isAdminEmail = (e) => String(e || '').trim().toLowerCase() === ADMIN_EMAIL;
// Guest free-preview abuse limit: 3/day per email + per IP, counting only
// orders that actually start generating. Entries are recorded at generation
// start (never-generated orders don't count) and released if that order
// later fails or is deleted (failed/deleted orders don't count).
// SECURITY: the admin exemption applies ONLY to a verified authenticated
// admin session. req.user is set exclusively by optionalAuth/requireAuth
// after supabase.auth.getUser(token) validates the bearer token server-side,
// so typing the admin email into the guest funnel grants nothing.
export const isVerifiedAdmin = (req) => isAdminEmail(req?.user?.email);
// Client IP for rate limits: Express `trust proxy: 1` derives req.ip from
// X-Forwarded-For trusting only Render's proxy hop, so a client-supplied
// XFF prefix / body field can't spoof it. cf-connecting-ip is honoured
// ONLY if TRUST_CLOUDFLARE_IP=1 (set when actually behind Cloudflare);
// on the direct Render origin that header is client-spoofable.
export function clientIp(req) {
  if (process.env.TRUST_CLOUDFLARE_IP === '1') {
    const cf = String(req.headers['cf-connecting-ip'] || '').trim();
    if (cf) return cf.replace(/^::ffff:/, '');
  }
  return String(req.ip || req.socket?.remoteAddress || 'unknown').replace(/^::ffff:/, '');
}
// Raw IPs are never stored: orders carry an HMAC hash for DB-side counting.
export const ipHash = (req) => crypto.createHmac('sha256', GUEST_SECRET).update(`ip:${clientIp(req)}`).digest('hex').slice(0, 32);
const guestBuckets = new Map();
function guestAbuseCheck(req, email, exempt = false) {
  if (exempt) return true;
  const day = 24*60*60*1000, now = Date.now();
  for (const key of [`email:${email}`, `ip:${clientIp(req)}`]) {
    const hits = (guestBuckets.get(key) || []).filter((h) => now - h.t < day);
    guestBuckets.set(key, hits);
    if (hits.length >= 3) return false;
  }
  return true;
}
function guestAbuseRecord(req, email, orderId, exempt = false) {
  if (exempt) return;
  const now = Date.now();
  for (const key of [`email:${email}`, `ip:${clientIp(req)}`]) {
    const hits = guestBuckets.get(key) || [];
    if (!hits.some((h) => h.orderId === orderId)) hits.push({ t: now, orderId });
    guestBuckets.set(key, hits);
  }
}
function guestAbuseRelease(orderId) {
  for (const [key, hits] of guestBuckets) {
    const kept = hits.filter((h) => h.orderId !== orderId);
    if (kept.length !== hits.length) guestBuckets.set(key, kept);
  }
}
// DB-side email count: only guest orders that generated / are generating.
// DB status 'paid' covers paid/queued/generating/ready; 'pending'
// (created/uploaded/checkout) and 'failed' never count. Logged-in/admin
// orders with the same email don't count either (guest metadata only).
async function countPaidOrders({ email = null, ipHashValue = null, userId = null, guestOnly = false }) {
  if (!supabase) return 0;
  const since = new Date(Date.now() - 24*60*60*1000).toISOString();
  let q = supabase.from('orders').select('id', { count: 'exact', head: true })
    .eq('status', 'paid').gte('updated_at', since);
  if (email) q = q.eq('email', email);
  if (ipHashValue) q = q.eq('metadata->>ip_hash', ipHashValue);
  if (userId) q = q.eq('user_id', userId);
  if (guestOnly) q = q.eq('metadata->>guest', 'true');
  const { count, error } = await q;
  if (error) { console.error('[limits] count failed', error.message); return 0; }
  return count || 0;
}
// Guest free preview: BOTH limits independently, 3/day per email AND
// 3/day per IP (rotating fake emails from one IP still blocks). DB counts
// survive restarts/redeploys; in-memory buckets cover the same process.
async function guestGeneratedCount(email, exempt = false) {
  if (exempt) return 0;
  return countPaidOrders({ email, guestOnly: true });
}
async function guestIpGeneratedCount(req, exempt = false) {
  if (exempt) return 0;
  return countPaidOrders({ ipHashValue: ipHash(req), guestOnly: true });
}
// Logged-in sanity caps (paid product, so generous): 20 generation
// starts/day per account AND 20/day per IP. Verified admin exempt.
const ACCOUNT_DAILY_LIMIT = 20;
async function accountLimitReached(req) {
  if (isVerifiedAdmin(req) || !req.user?.id) return false;
  const [byAccount, byIp] = await Promise.all([
    countPaidOrders({ userId: req.user.id }),
    countPaidOrders({ ipHashValue: ipHash(req) }),
  ]);
  return byAccount >= ACCOUNT_DAILY_LIMIT || byIp >= ACCOUNT_DAILY_LIMIT;
}
// Is this delivery email already a registered account? Primary source is
// Supabase Auth via the service-role admin API (profiles is not populated
// by signup, so it is only a fallback). The hardcoded admin email always
// counts as registered. Returns { registered, userId }.
async function findRegisteredUser(email) {
  const target = String(email || '').trim().toLowerCase();
  if (!target) return { registered: false, userId: null };
  if (isAdminEmail(target)) return { registered: true, userId: null };
  if (!supabase) return { registered: false, userId: null };
  try {
    // No get-by-email in the JS admin API: page through users (small base;
    // 10 pages x 1000 is a hard cap, profiles fallback covers beyond that).
    for (let page = 1; page <= 10; page++) {
      const { data, error } = await supabase.auth.admin.listUsers({ page, perPage: 1000 });
      if (error) throw error;
      const users = data?.users || [];
      const hit = users.find((u) => String(u.email || '').trim().toLowerCase() === target);
      if (hit) return { registered: true, userId: hit.id };
      if (users.length < 1000) break;
    }
    return { registered: false, userId: null };
  } catch (e) {
    console.error('[guest] auth user lookup failed, trying profiles', e.message);
    try {
      const { data } = await supabase.from('profiles').select('id,email').ilike('email', target).limit(1);
      if (data?.length) return { registered: true, userId: data[0].id };
    } catch {}
    return { registered: false, userId: null };
  }
}
// Guest-funnel gate for a delivery email. Registered email requires a
// verified session for that SAME email; anyone else (incl. unauthenticated
// admin-email typing, or a different logged-in user) is blocked. Returns
// { blocked, registered, sameUser, exempt }.
async function guestEmailGate(req, email) {
  const verifiedEmail = String(req?.user?.email || '').trim().toLowerCase();
  const sameUser = Boolean(verifiedEmail && verifiedEmail === String(email || '').trim().toLowerCase());
  const { registered } = await findRegisteredUser(email);
  return {
    registered,
    sameUser,
    blocked: registered && !sameUser,
    // Preview-limit exemption: verified admin session only, never the
    // typed delivery email.
    exempt: isVerifiedAdmin(req),
  };
}
const EMAIL_REGISTERED_ERROR = { error: 'This email already has an account. Log in to continue.', code: 'email_registered' };
// Bump when Privacy/Terms change materially; acceptance is recorded per order.
export const LEGAL_VERSION = '2026-12-24';

const STATUSES = ['created', 'uploaded', 'checkout_started', 'paid', 'queued_for_generation', 'generating', 'ready', 'failed'];
const ALLOWED = {
  style: ['corporate','creative','linkedin','executive'],
  background: ['studio gray','soft white','office blur','outdoor city','warm beige'],
  outfit: ['business suit','blazer and shirt','smart casual sweater','black turtleneck','button-down shirt'],
  presentation: ['man','woman','non-binary'],
  generation_mode: ['lora','face_tower'],
};
// Generation mode is user-selected: 'lora' trains a per-customer LoRA
// (new poses, identity learned, can drift, ~15-25 min); 'face_tower'
// preserves the face/head from a selfie and generates only outfit +
// background around it (faster, pose/expression from selfie, prototype).
export const normalizeGenerationMode = (m) => ALLOWED.generation_mode.includes(m) ? m : 'lora';
// Presentation is user-selected (required at order creation), never assumed.
// Legacy orders without it generate as neutral 'person'.
export const presentationSubject = (p) => p === 'man' ? 'man' : p === 'woman' ? 'woman' : 'person';
export const presentationNegative = (p) => p === 'man' ? 'woman, female, feminine, different gender presentation' : p === 'woman' ? 'man, male, masculine, different gender presentation' : 'different gender presentation';
// In-memory per-IP rate limiter (single Render instance; move to Redis if scaled).
const rateBuckets = new Map();
function rateLimit(max, windowMs) {
  return (req, res, next) => {
    // Verified admin session testing the guest funnel is exempt from its
    // per-IP limits. Requires optionalAuth to run before rateLimit on
    // those routes; a typed admin email in the body grants nothing.
    if (isVerifiedAdmin(req) && (req.path === '/api/guest/orders' || req.path === '/api/orders' || /^\/api\/orders\/[^/]+\/checkout$/.test(req.path))) return next();
    const key = `${clientIp(req)}:${req.path.split('/').slice(0,3).join('/')}`;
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
// Guest access token: deterministic HMAC of order id (no token stored).
const GUEST_SECRET = process.env.GUEST_ACCESS_SECRET || process.env.KAGGLE_WEBHOOK_SECRET || process.env.SUPABASE_SERVICE_ROLE_KEY || 'dev-guest-secret';
export const guestToken = (orderId) => crypto.createHmac('sha256', GUEST_SECRET).update(`guest:${orderId}`).digest('base64url');
export const validGuestToken = (orderId, token) => {
  if (!token || typeof token !== 'string') return false;
  const a = Buffer.from(guestToken(orderId)); const b = Buffer.from(token);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};
export const isLockedGuest = (order) => Boolean(order?.guest && !order?.unlocked);
async function sendGuestEmail(order, subject, text) {
  if (!process.env.RESEND_API_KEY || !process.env.EMAIL_FROM) return false;
  try {
    const r = await fetch('https://api.resend.com/emails', { method:'POST',
      headers:{Authorization:`Bearer ${process.env.RESEND_API_KEY}`,'Content-Type':'application/json'},
      body: JSON.stringify({ from: process.env.EMAIL_FROM, to: order.email, subject, text }) });
    return r.ok;
  } catch { return false; }
}
async function sendReadyEmail(order) {
  if (!process.env.RESEND_API_KEY || !process.env.EMAIL_FROM || order._emailed) return;
  try {
    const r = await fetch('https://api.resend.com/emails', { method:'POST',
      headers:{Authorization:`Bearer ${process.env.RESEND_API_KEY}`,'Content-Type':'application/json'},
      body: JSON.stringify({ from: process.env.EMAIL_FROM, to: order.email,
        subject: 'Your HeadshotProMax headshots are ready',
        text: `Your headshots are ready. View them here: ${APP_URL}/?order=${order.id}${order.guest ? `&token=${guestToken(order.id)}` : ''}` }) });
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
    presentation: ALLOWED.presentation.includes(row.presentation) ? row.presentation : (ALLOWED.presentation.includes(meta.presentation) ? meta.presentation : null),
    generation_mode: normalizeGenerationMode(row.generation_mode || meta.generation_mode),
    checkout_kind: meta.checkout_kind || (isAdminMarker(row.stripe_session_id) ? 'admin' : null),
    generation_provider: meta.generation_provider || null,
    modal_job_id: meta.modal_job_id || null,
    kaggle_kernel: meta.kaggle_kernel || null,
    kaggle_queued_at: meta.kaggle_queued_at || null,
    kaggle_pushed_at: meta.kaggle_pushed_at || null,
    kaggle_manual_hold: Boolean(meta.kaggle_manual_hold),
    kaggle_signed_url_ttl_sec: meta.kaggle_signed_url_ttl_sec || null,
    legal_accepted_at: meta.legal_accepted_at || null,
    legal_version: meta.legal_version || null,
    selfies_deleted_at: meta.selfies_deleted_at || null,
    refund_status: meta.refund_status || null,
    refund_requested_at: meta.refund_requested_at || null,
    guest: Boolean(meta.guest), unlocked: Boolean(meta.unlocked), unlock_kind: meta.unlock_kind || null,
    client_request_id: meta.client_request_id || null,
    ip_hash: meta.ip_hash || null,
    status: meta.app_status || row.status };
}
// User-facing state machine: only Generating / Completed / Failed.
// Internal states (created/uploaded/checkout/paid/queued) map to Generating.
export const displayStatus = (o) => o?.status === 'failed' ? 'failed'
  : (o?.status === 'ready' || o?.result_paths?.length) ? 'completed' : 'generating';
const GENERATION_TIMEOUT_MS = (Number(process.env.GENERATION_TIMEOUT_MIN) || 90) * 60_000;
async function listOrders(limit = 100) {
  if (!supabase) return [...demoOrders.values()];
  const { data } = await supabase.from('orders').select('*').order('created_at', { ascending: false }).limit(limit);
  return (data || []).map(hydrateOrder);
}
// Kaggle free queue can sit >1000 deep for hours (2026-12-24). A queued
// kernel is not a stall: never watchdog-fail/delete selfies while Kaggle
// says queued/running and the signed selfie URLs in its config are still
// valid. URLs are minted at push with a long TTL; legacy pushes used 2h.
const KAGGLE_SIGNED_URL_TTL_SEC = Number(process.env.KAGGLE_SIGNED_URL_TTL_SEC) || 72 * 3600;
const kaggleStatusCache = new Map();
async function kaggleKernelStatus(order) {
  const slug = String(order?.kaggle_kernel || '').split('/').pop();
  if (!slug || !process.env.KAGGLE_USERNAME) return null;
  const hit = kaggleStatusCache.get(slug);
  if (hit && Date.now() - hit.at < 60_000) return hit.status;
  try {
    const auth = process.env.KAGGLE_API_TOKEN ? `Bearer ${process.env.KAGGLE_API_TOKEN}`
      : `Basic ${Buffer.from(`${process.env.KAGGLE_USERNAME}:${process.env.KAGGLE_KEY}`).toString('base64')}`;
    const res = await fetch(`https://www.kaggle.com/api/v1/kernels/status?userName=${encodeURIComponent(process.env.KAGGLE_USERNAME)}&kernelSlug=${encodeURIComponent(slug)}`,
      { headers: { Authorization: auth } });
    const body = await res.json().catch(() => ({}));
    const status = res.ok ? (body.status || null) : null;
    kaggleStatusCache.set(slug, { at: Date.now(), status });
    return status;
  } catch { return null; }
}
async function failIfStale(order) {
  if (!order || !['paid', 'queued_for_generation', 'generating'].includes(order.status)) return order;
  // Held in our server-side Kaggle queue: waiting for the single Kaggle
  // slot is not a stall. The active order's watchdog frees the slot and
  // advanceKaggleQueue() then pushes this one (fresh signed URLs then).
  if (isHeldKaggleOrder(order) || order.kaggle_manual_hold) return order;
  if (isActiveKaggleOrder(order)) {
    const pushedAt = Date.parse(order.kaggle_pushed_at || '') || 0;
    const ttlSec = Number(order.kaggle_signed_url_ttl_sec) || 7200; // legacy pushes
    const ageMs = pushedAt ? Date.now() - pushedAt : 0;
    const kStatus = await kaggleKernelStatus(order).catch(() => null);
    if (kStatus === 'queued' || kStatus === 'running') {
      // URLs still valid: waiting in Kaggle's queue, selfies protected.
      if (!pushedAt || ageMs < (ttlSec - 600) * 1000) return order;
      if (kStatus === 'running') return order; // already downloaded selfies
      // Queued past URL expiry: this kernel version can only fail on
      // download. Re-hold (selfies kept); queue advance re-pushes a fresh
      // version with fresh long-TTL URLs. Stale callbacks are ignored
      // while held (see handleGenerationCallback).
      await logEvent(order.id, 'kaggle_rehold',
        `Kernel queued past signed-URL expiry (${Math.round(ageMs / 60000)} min); re-held for fresh push, selfies preserved`).catch(() => {});
      return updateOrder(order.id, { status: 'queued_for_generation', error: null,
        generation_provider: 'kaggle', kaggle_kernel: null, kaggle_pushed_at: null,
        kaggle_signed_url_ttl_sec: null,
        kaggle_queued_at: order.kaggle_queued_at || new Date().toISOString() });
    }
    // Status check failed/unknown: fail open while URLs could be valid.
    if (!kStatus && pushedAt && ageMs < ttlSec * 1000) return order;
  }
  const since = Date.parse(order.updated_at || order.created_at) || 0;
  if (!since || Date.now() - since < GENERATION_TIMEOUT_MS) return order;
  await logEvent(order.id, 'generation_timeout', `No result within ${GENERATION_TIMEOUT_MS / 60000} min; marked failed by watchdog`).catch(() => {});
  const failed = await updateOrder(order.id, { status: 'failed',
    error: 'Generation timed out. Your selfies were deleted for privacy — please create a new order and re-upload, or contact support for a refund.' });
  await deleteSelfies(order.id).catch(() => {});
  return failed || order;
}
async function watchdogSweep() {
  try {
    const rows = await listOrders(100);
    for (const o of rows) await failIfStale(o);
    // A watchdog-failed Kaggle order frees the single slot for held orders.
    await advanceKaggleQueue('watchdog', { force: true });
  } catch (e) { console.error('[watchdog]', e.message); }
}
setInterval(watchdogSweep, 5 * 60_000).unref?.();

function toDbOrder(order) {
  const payload = { ...order };
  delete payload.checkout_kind;
  delete payload.generation_provider;
  delete payload.modal_job_id;
  delete payload.kaggle_kernel;
  delete payload.kaggle_queued_at;
  delete payload.kaggle_pushed_at;
  delete payload.kaggle_manual_hold;
  delete payload.kaggle_signed_url_ttl_sec;
  delete payload.presentation; // metadata only; live table has no such column
  delete payload.generation_mode; // metadata only
  delete payload.legal_accepted_at; delete payload.legal_version; delete payload.selfies_deleted_at; delete payload.refund_status; delete payload.refund_requested_at; delete payload.guest; delete payload.unlocked; delete payload.unlock_kind; delete payload.client_request_id; delete payload.retry; delete payload.ip_hash;
  payload.metadata = { ...(order.metadata || {}),
    style: order.style, background: order.background, outfit: order.outfit,
    ...(order.presentation ? { presentation: order.presentation } : {}),
    generation_mode: normalizeGenerationMode(order.generation_mode),
    ...(order.checkout_kind ? { checkout_kind: order.checkout_kind } : {}),
    ...(order.generation_provider ? { generation_provider: order.generation_provider } : {}),
    ...(order.modal_job_id ? { modal_job_id: order.modal_job_id } : {}),
    ...(order.kaggle_kernel ? { kaggle_kernel: order.kaggle_kernel } : {}),
    ...(order.kaggle_queued_at ? { kaggle_queued_at: order.kaggle_queued_at } : {}),
    ...(order.kaggle_pushed_at ? { kaggle_pushed_at: order.kaggle_pushed_at } : {}),
    ...(order.kaggle_manual_hold ? { kaggle_manual_hold: true } : {}),
    ...(order.kaggle_signed_url_ttl_sec ? { kaggle_signed_url_ttl_sec: order.kaggle_signed_url_ttl_sec } : {}),
    ...(order.legal_accepted_at ? { legal_accepted_at: order.legal_accepted_at } : {}),
    ...(order.legal_version ? { legal_version: order.legal_version } : {}),
    ...(order.selfies_deleted_at ? { selfies_deleted_at: order.selfies_deleted_at } : {}),
    ...(order.refund_status ? { refund_status: order.refund_status } : {}),
    ...(order.refund_requested_at ? { refund_requested_at: order.refund_requested_at } : {}),
    ...(order.guest ? { guest: true } : {}), ...(order.unlocked ? { unlocked: true } : {}),
    ...(order.unlock_kind ? { unlock_kind: order.unlock_kind } : {}),
    ...(order.client_request_id ? { client_request_id: order.client_request_id } : {}),
    ...(order.ip_hash ? { ip_hash: order.ip_hash } : {}),
    app_status: order.status };
  // Explicit null clears a metadata field (e.g. kaggle_queued_at once the
  // kernel is actually pushed, kaggle_kernel when an order is re-held).
  for (const f of ['generation_provider', 'modal_job_id', 'kaggle_kernel', 'kaggle_queued_at', 'kaggle_pushed_at', 'kaggle_manual_hold', 'kaggle_signed_url_ttl_sec']) {
    if (order[f] === null) delete payload.metadata[f];
  }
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
  // State machine: created -> generating -> completed/failed. Terminal
  // states never regress (callback/webhook retries); generating never goes
  // back to created/uploaded/checkout. Explicit retry:true bypasses.
  if (patch.status && patch.status !== order.status && !patch.retry) {
    const terminal = ['ready', 'failed'].includes(order.status);
    const backwards = order.status === 'generating' && ['created', 'uploaded', 'checkout_started'].includes(patch.status);
    if (terminal || backwards) {
      console.error('[state] blocked', order.id, order.status, '->', patch.status);
      const { status, ...rest } = patch;
      if (!Object.keys(rest).length) return order;
      return saveOrder({ ...order, ...rest, updated_at: new Date().toISOString() });
    }
  }
  const { retry, ...clean } = patch;
  const saved = await saveOrder({ ...order, ...clean, updated_at: new Date().toISOString() });
  // Failed guest previews don't count toward the 3/day free-preview limit.
  if (clean.status === 'failed') guestAbuseRelease(id);
  return saved;
}

// Privacy promise, enforced in code: uploaded selfies are deleted from
// storage (and uploads rows removed) as soon as generation finishes or
// fails. Generated headshots stay in the user's account until they delete
// the creation. Best-effort but logged; never throws into the order flow.
async function deleteSelfies(orderId) {
  try {
    let removed = 0;
    if (supabase) {
      const { data: files } = await supabase.storage.from('selfies').list(orderId);
      const paths = (files || []).map((f) => `${orderId}/${f.name}`);
      if (paths.length) {
        const { error } = await supabase.storage.from('selfies').remove(paths);
        if (error) throw error;
        removed = paths.length;
      }
      await supabase.from('uploads').delete().eq('order_id', orderId);
    }
    await updateOrder(orderId, { upload_paths: [], selfies_deleted_at: new Date().toISOString() });
    await logEvent(orderId, 'selfies_deleted', `${removed} selfie file(s) deleted after generation`);
    return removed;
  } catch (e) {
    console.error('[privacy] selfie deletion failed', orderId, e.message);
    await logEvent(orderId, 'selfies_delete_failed', e.message).catch(() => {});
    return 0;
  }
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
  const subject = presentationSubject(order.presentation);
  const faceTower = normalizeGenerationMode(order.generation_mode) === 'face_tower';
  // Face+Head tower v1 on Cloudflare: no mask API, so face preservation is
  // prompt-enforced (weaker than Kaggle inpainting+composite). Keep the
  // head/face from the selfie; generate only clothes + background.
  const prompt = faceTower
    ? `Face-preserve edit: keep the exact same ${subject}'s head and face from the first reference photo pixel-faithful — same eyes, eyebrows, nose, mouth, cheeks, jawline, beard, hairline, hairstyle, skin tone, age, expression and head angle. Do not redraw, beautify, slim or change the face or head at all. Keep the same gender presentation; avoid: ${presentationNegative(order.presentation)}. Generate ONLY a new ${order.outfit} on the body below the neck and replace the background with a ${BG_PROMPT[bg] || BG_PROMPT['studio gray']}, soft even studio lighting, ${order.style} style, head and shoulders portrait, photorealistic, natural skin texture, sharp focus.`
    : `Edit the reference photos into a professional headshot of the exact same ${subject}. This is a photo edit of the exact same ${subject}, not a new person and not a lookalike. Keep the same gender presentation as the reference photos; do not turn them into a ${order.presentation === 'man' ? 'woman' : order.presentation === 'woman' ? 'man' : 'different presentation'}. Avoid: ${presentationNegative(order.presentation)}. Preserve their identity exactly: same face shape, eyes, eyebrows, nose, mouth, ears, jawline, beard shape, beard color and density, hairline, hairstyle, hair color, skin tone, skin texture, age and body build. Keep the same head angle and a natural expression. Do not beautify, do not slim the face or body, do not smooth or airbrush the skin, do not change the age, do not make them look like a model or a different individual. Change ONLY these three things: replace the background with a ${BG_PROMPT[bg] || BG_PROMPT['studio gray']}, replace the outfit with a ${order.outfit}, and use soft, even studio lighting. ${order.style} style, head and shoulders portrait, photorealistic, natural skin texture, sharp focus.`;
  const form = buildCloudflareForm({ prompt, imageBuffers: faceTower ? smallRefs.slice(0,1) : smallRefs, seed: 1000 + i, guidance: faceTower ? 2.0 : 2.5 });
  const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${process.env.CLOUDFLARE_ACCOUNT_ID}/ai/run/${CF_MODEL}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${process.env.CLOUDFLARE_API_TOKEN}` },
    body: form,
  });
  const buf = Buffer.from(await res.arrayBuffer());
  if (!res.ok) throw new Error(`Cloudflare error ${res.status}: ${buf.toString('utf8').slice(0,300)}`);
  return parseCloudflareImage(res.headers.get('content-type'), buf);
}

async function triggerCloudflareGeneration(order) {
  if (['generating','ready'].includes(order.status) && order.result_paths?.length) return order;
  if (!cloudflareReady) {
    await logEvent(order.id, 'generation_queued', 'No generation provider configured');
    return updateOrder(order.id, { status: 'queued_for_generation' });
  }
  if (!supabase) throw new Error('Supabase is required for generation (selfie storage).');
  await logEvent(order.id, 'generation_started', `${PACK_SIZE} headshots mode=${normalizeGenerationMode(order.generation_mode)} provider=cloudflare, ${order.style}/${order.background}/${order.outfit}/${order.presentation || 'unspecified'}`);
  await updateOrder(order.id, { status: 'generating', error: null, generation_provider: 'cloudflare' });
  const { data: files } = await supabase.storage.from('selfies').list(order.id);
  const selfiePaths = (files || []).map((f) => `${order.id}/${f.name}`).sort();
  if (selfiePaths.length < 6) throw new Error('Upload at least 6 selfies for this order.');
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
    const failed = await updateOrder(order.id, { status: 'failed',
      error: `Generation failed. Your selfies were deleted for privacy — please create a new order and re-upload, or contact support for a refund. ${errors[0] || ''}`.slice(0,500) });
    await deleteSelfies(order.id);
    return getOrder(order.id) || failed;
  }
  await logEvent(order.id, errors.length ? 'generation_partial' : 'generation_succeeded',
    `${resultPaths.length}/${PACK_SIZE} headshots delivered`);
  const ready = await updateOrder(order.id, { status: 'ready', result_paths: resultPaths,
    error: errors.length ? `${errors.length} of ${PACK_SIZE} generations failed; delivered ${resultPaths.length}.` : null });
  await deleteSelfies(order.id);
  await sendReadyEmail(ready);
  return getOrder(order.id) || ready;
}

// ---------- AI generation: Modal LoRA (preferred when configured) ----------
// Async: POST signed selfie URLs to the Modal submit endpoint, which spawns
// the GPU training job and returns a job id at once. Results come back via
// POST /api/modal/callback (shared-secret verified). Order stays
// 'generating' until the callback lands (~15-30 min: train + generate).
async function triggerModalGeneration(order) {
  if (!supabase) throw new Error('Supabase is required for generation (selfie storage).');
  const { data: files } = await supabase.storage.from('selfies').list(order.id);
  const selfiePaths = (files || []).map((f) => `${order.id}/${f.name}`).sort();
  if (selfiePaths.length < 6) throw new Error('Upload at least 6 selfies for this order.');
  const selfieUrls = [];
  for (const p of selfiePaths.slice(0, 12)) {
    const { data, error } = await supabase.storage.from('selfies').createSignedUrl(p, KAGGLE_SIGNED_URL_TTL_SEC);
    if (error || !data?.signedUrl) throw new Error('Could not sign a selfie URL for Modal.');
    selfieUrls.push(data.signedUrl);
  }
  const headers = { 'Content-Type': 'application/json',
    'X-Webhook-Secret': process.env.MODAL_WEBHOOK_SECRET };
  if (process.env.MODAL_TOKEN_ID && process.env.MODAL_TOKEN_SECRET) {
    headers['Modal-Key'] = process.env.MODAL_TOKEN_ID;
    headers['Modal-Secret'] = process.env.MODAL_TOKEN_SECRET;
  }
  const res = await fetch(process.env.MODAL_ENDPOINT_URL, {
    method: 'POST', headers,
    body: JSON.stringify({
      order_id: order.id, selfie_urls: selfieUrls,
      style: order.style, background: order.background, outfit: order.outfit, presentation: order.presentation || null,
      generation_mode: normalizeGenerationMode(order.generation_mode),
      pack_size: PACK_SIZE, callback_url: `${APP_URL}/api/modal/callback`,
    }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.accepted) {
    throw new Error(`Modal submit failed ${res.status}: ${JSON.stringify(body).slice(0, 300)}`);
  }
  await logEvent(order.id, 'generation_started',
    `Modal LoRA job ${body.job_id || '?'} mode=${normalizeGenerationMode(order.generation_mode)} (${selfieUrls.length} selfies, ${order.style}/${order.background}/${order.outfit}/${order.presentation || 'unspecified'})`);
  return updateOrder(order.id, { status: 'generating', error: null,
    generation_provider: 'modal', modal_job_id: body.job_id || null });
}

// ---------- AI generation: Kaggle LoRA (free T4, when configured) ----------
// Pushes kaggle_app/kernel.py as a PRIVATE script kernel per order via the
// Kaggle API (basic auth username:key), config injected into the source.
// SECURITY: injected config holds long-TTL (72h) signed selfie URLs +
// webhook secret,
// visible only to the Kaggle account owner in that private kernel. Rotate
// KAGGLE_WEBHOOK_SECRET periodically; delete old hpm-* kernels.
async function signedSelfieUrls(order, providerLabel) {
  if (!supabase) throw new Error('Supabase is required for generation (selfie storage).');
  const { data: files } = await supabase.storage.from('selfies').list(order.id);
  const selfiePaths = (files || []).map((f) => `${order.id}/${f.name}`).sort();
  if (selfiePaths.length < 6) throw new Error('Upload at least 6 selfies for this order.');
  const urls = [];
  for (const p of selfiePaths.slice(0, 12)) {
    const { data, error } = await supabase.storage.from('selfies').createSignedUrl(p, 7200);
    if (error || !data?.signedUrl) throw new Error(`Could not sign a selfie URL for ${providerLabel}.`);
    urls.push(data.signedUrl);
  }
  return urls;
}

export function buildKaggleKernelSource(template, config) {
  const line = 'ORDER_CONFIG = None  # __ORDER_CONFIG_PLACEHOLDER__';
  if (!template.includes(line)) throw new Error('Kaggle kernel template placeholder missing.');
  // JSON is valid Python for our config (strings/ints/lists only).
  return template.replace(line, `ORDER_CONFIG = ${JSON.stringify(config)}`);
}

async function triggerKaggleGeneration(order) {
  const selfieUrls = await signedSelfieUrls(order, 'Kaggle');
  const secret = process.env.KAGGLE_WEBHOOK_SECRET || process.env.MODAL_WEBHOOK_SECRET;
  const template = fs.readFileSync(path.join(__dirname, '..', 'kaggle_app', 'kernel.py'), 'utf8');
  const source = buildKaggleKernelSource(template, {
    order_id: order.id, selfie_urls: selfieUrls,
    style: order.style, background: order.background, outfit: order.outfit, presentation: order.presentation || null,
    generation_mode: normalizeGenerationMode(order.generation_mode),
    pack_size: PACK_SIZE, callback_url: `${APP_URL}/api/kaggle/callback`,
    webhook_secret: secret,
  });
  const slugName = `hpm-${order.id.replace(/-/g, '').slice(0, 12)}`;
  const slug = `${process.env.KAGGLE_USERNAME}/${slugName}`;
  const authHeader = process.env.KAGGLE_API_TOKEN
    ? `Bearer ${process.env.KAGGLE_API_TOKEN}`
    : `Basic ${Buffer.from(`${process.env.KAGGLE_USERNAME}:${process.env.KAGGLE_KEY}`).toString('base64')}`;
  const res = await fetch('https://www.kaggle.com/api/v1/kernels/push', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: authHeader },
    body: JSON.stringify({
      slug, newTitle: slugName, text: source, language: 'python',
      kernelType: 'script', isPrivate: true, enableGpu: true,
      // 90 min cap (Kaggle default reservation is 12h): a hung/queued
      // kernel must not hold a GPU session slot, matching our watchdog.
      timeout: 5400,
      enableInternet: true, machineShape: 'NvidiaTeslaT4',
      // Weight cache: attached Kaggle models mount read-only under
      // /kaggle/input, skipping the ~6.5GB HF SDXL download per order.
      // KAGGLE_MODEL_SOURCES = comma list of five-part refs
      // owner/model/framework/instance/version (defaults: official
      // Stability SDXL base + fp16-fix VAE). Set to "none" to disable.
      // KAGGLE_SDXL_DATASET optionally attaches a dataset instead/additionally.
      // Kernel discovers weights by structure and falls back to HF.
      datasetDataSources: (process.env.KAGGLE_SDXL_DATASET || '')
        .split(',').map((s) => s.trim()).filter(Boolean),
      modelDataSources: process.env.KAGGLE_MODEL_SOURCES === 'none' ? []
        : (process.env.KAGGLE_MODEL_SOURCES ||
           'stabilityai/stable-diffusion-xl/pytorch/base-1-0/1,' +
           'kawchar85/sdxl-vae-fp16-fix/pytorch/default/1')
          .split(',').map((s) => s.trim()).filter(Boolean),
      competitionDataSources: [],
      kernelDataSources: [], categoryIds: [],
    }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body.error) {
    throw new Error(`Kaggle push failed ${res.status}: ${JSON.stringify(body).slice(0, 300)}`);
  }
  await logEvent(order.id, 'generation_started',
    `Kaggle kernel ${slug} mode=${normalizeGenerationMode(order.generation_mode)} (${selfieUrls.length} selfies, ${order.style}/${order.background}/${order.outfit}/${order.presentation || 'unspecified'})`);
  return updateOrder(order.id, { status: 'generating', error: null,
    generation_provider: 'kaggle', kaggle_kernel: slug,
    kaggle_manual_hold: null, kaggle_signed_url_ttl_sec: KAGGLE_SIGNED_URL_TTL_SEC,
    kaggle_pushed_at: new Date().toISOString(), kaggle_queued_at: null });
}


// ---------- Kaggle serialization: max 1 Kaggle order in flight ----------
// Kaggle allows only 2 concurrent GPU batch sessions per account and a
// queued kernel never starts while slots are held (2026-12-24: two orders
// sat queued 30-45 min, quota fine). So we serialize server-side: extra
// Kaggle orders are held in DB as queued_for_generation (user still sees
// Generating) and pushed only after the in-flight order's callback,
// failure, or watchdog timeout. Signed selfie URLs are minted inside
// triggerKaggleGeneration at actual push time, never while held, so they
// cannot expire in our queue. Single Render instance: an in-process lock
// serializes the check-and-push decision; DB metadata is the durable
// state across restarts (boot/poll/watchdog advance the queue).
function isHeldKaggleOrder(o) {
  return Boolean(o) && o.status === 'queued_for_generation' && !o.kaggle_pushed_at &&
    Boolean(o.kaggle_queued_at || o.generation_provider === 'kaggle');
}
function isActiveKaggleOrder(o) {
  return Boolean(o) && ['paid', 'queued_for_generation', 'generating'].includes(o.status) &&
    !isHeldKaggleOrder(o) &&
    Boolean(o.kaggle_kernel || o.kaggle_pushed_at ||
      (o.generation_provider === 'kaggle' && o.status === 'generating'));
}
const kaggleQueuedTime = (o) => Date.parse(o.kaggle_queued_at || o.created_at) || 0;
let kaggleLock = Promise.resolve();
function withKaggleLock(fn) {
  const run = kaggleLock.then(() => fn());
  kaggleLock = run.then(() => {}, () => {});
  return run;
}
async function enqueueOrPushKaggle(orderInput) {
  return withKaggleLock(async () => {
    const order = await getOrder(orderInput.id).catch(() => null) || orderInput;
    if (['ready', 'failed'].includes(order.status)) return order;
    if (order.kaggle_manual_hold) {
      // Operator/user hold: stay in server queue, selfies protected,
      // never auto-push until the hold is cleared.
      if (isHeldKaggleOrder(order)) return order;
      return updateOrder(order.id, { status: 'queued_for_generation', error: null,
        generation_provider: 'kaggle', kaggle_kernel: null, kaggle_pushed_at: null,
        kaggle_queued_at: order.kaggle_queued_at || new Date().toISOString() });
    }
    // Already pushed to Kaggle (duplicate checkout/webhook/poll): never
    // push the same order twice. Retry clears kaggle_kernel first.
    if (isActiveKaggleOrder(order) && order.kaggle_kernel) return order;
    const rows = await listOrders(100);
    const actives = [];
    for (const o of rows) {
      if (o.id === order.id || !isActiveKaggleOrder(o)) continue;
      const checked = await failIfStale(o).catch(() => o);
      if (isActiveKaggleOrder(checked)) actives.push(checked);
    }
    const heldAhead = rows.filter((o) => o.id !== order.id && isHeldKaggleOrder(o) &&
      (!order.kaggle_queued_at || kaggleQueuedTime(o) < kaggleQueuedTime(order) ||
        (kaggleQueuedTime(o) === kaggleQueuedTime(order) && o.id < order.id)));
    if (!actives.length && !heldAhead.length) {
      return triggerKaggleGeneration(order); // mints signed URLs now
    }
    if (isHeldKaggleOrder(order)) return order;
    const held = await updateOrder(order.id, { status: 'queued_for_generation', error: null,
      generation_provider: 'kaggle', kaggle_kernel: null, kaggle_pushed_at: null,
      kaggle_queued_at: new Date().toISOString() });
    await logEvent(order.id, 'kaggle_queued',
      `Held in server queue (${actives.length} Kaggle order in flight, ${heldAhead.length} ahead); pushes when the slot frees`);
    return held;
  });
}
let lastKaggleAdvanceAt = 0;
async function advanceKaggleQueue(reason = 'advance', { force = false } = {}) {
  if (!kaggleReady) return null;
  const now = Date.now();
  if (!force && now - lastKaggleAdvanceAt < 15_000) return null;
  lastKaggleAdvanceAt = now;
  try {
    const rows = await listOrders(100);
    for (const o of rows) {
      if (!isActiveKaggleOrder(o)) continue;
      const checked = await failIfStale(o).catch(() => o);
      if (isActiveKaggleOrder(checked)) return null; // slot still busy
    }
    const held = rows.filter((o) => isHeldKaggleOrder(o) && !o.kaggle_manual_hold)
      .sort((a, b) => kaggleQueuedTime(a) - kaggleQueuedTime(b) || String(a.id).localeCompare(String(b.id)));
    if (!held.length) return null;
    await logEvent(held[0].id, 'kaggle_queue_advance', `Kaggle slot free (${reason}); pushing held order`);
    // Full provider cascade for the held order: Kaggle push under the
    // lock, existing retry/Cloudflare fallback if the push itself fails.
    return await triggerGeneration(held[0]);
  } catch (e) {
    console.error('[kaggle-queue]', e.message);
    return null;
  }
}
function scheduleKaggleAdvance(reason) {
  setImmediate(() => { advanceKaggleQueue(reason, { force: true }).catch(() => {}); });
}

const generationInFlight = new Set();
async function triggerGeneration(order) {
  if (order.status === 'ready' && order.result_paths?.length) return order;
  if (generationInFlight.has(order.id)) return order; // duplicate checkout/webhook
  generationInFlight.add(order.id);
  try {
    const result = await triggerGenerationInner(order);
    // Terminal result frees the Kaggle slot for the next held order.
    if (result && ['ready', 'failed'].includes(result.status)) scheduleKaggleAdvance('generation-terminal');
    return result;
  } finally { generationInFlight.delete(order.id); }
}
async function triggerGenerationInner(order) {
  // Provider preference: Modal (clean paid GPU) > Kaggle (free T4) >
  // Cloudflare (free FLUX edit, identity drift). Submit failures cascade.
  const attempts = [];
  const mode = normalizeGenerationMode(order.generation_mode);
  // Both modes: Modal (L4, LoRA identity training + face_tower
  // inpainting) > Kaggle (free, queue-prone) > Cloudflare fallback.
  if (modalReady) attempts.push(['modal', triggerModalGeneration]);
  // Kaggle goes through the serialization gate: held orders return
  // queued_for_generation here and must NOT cascade to Cloudflare.
  if (kaggleReady) attempts.push(['kaggle', enqueueOrPushKaggle]);
  for (const [name, fn] of attempts) {
    try { return await fn(order); }
    catch (firstErr) {
      // Retry the same provider once before cascading to the next.
      try {
        await logEvent(order.id, `${name}_submit_retry`, `${firstErr.message} — retrying once`);
        await new Promise((r) => setTimeout(r, 2000));
        return await fn(order);
      } catch (e) {
      console.error(`[${name}] submit failed, falling back:`, e.message);
      await logEvent(order.id, `${name}_submit_failed`, `${e.message} — falling back`);
      if (!cloudflareReady && name === attempts[attempts.length - 1][0]) {
        const failed = await updateOrder(order.id, { status: 'failed',
          error: `Generation could not start. Your selfies were deleted for privacy — please create a new order and re-upload, or contact support for a refund. ${e.message}`.slice(0, 500) });
        await deleteSelfies(order.id);
        return getOrder(order.id) || failed;
      }
      }
    }
  }
  try { return await triggerCloudflareGeneration(order); }
  catch (e) {
    // Queued (no provider) is not a failure: keep selfies until a provider
    // runs. Anything else terminal: fail + delete selfies.
    const current = await getOrder(order.id).catch(() => null);
    if (current?.status === 'queued_for_generation') return current;
    console.error('[generation] terminal failure', e.message);
    await logEvent(order.id, 'generation_failed', e.message);
    const failed = await updateOrder(order.id, { status: 'failed',
      error: `Generation failed. Your selfies were deleted for privacy — please create a new order and re-upload, or contact support for a refund. ${e.message}`.slice(0, 500) });
    await deleteSelfies(order.id);
    return getOrder(order.id) || failed;
  }
}

// Modal result callback. Large JSON body (base64 images), so this route gets
// its own parser and must be registered before the global 64kb express.json.
async function handleGenerationCallback(provider, req, res) {
  const expected = (provider === 'kaggle'
    ? (process.env.KAGGLE_WEBHOOK_SECRET || process.env.MODAL_WEBHOOK_SECRET)
    : process.env.MODAL_WEBHOOK_SECRET) || '';
  const given = String(req.headers['x-webhook-secret'] || '');
  const ok = expected && given.length === expected.length &&
    crypto.timingSafeEqual(Buffer.from(given), Buffer.from(expected));
  if (!ok) return res.status(401).json({ error: 'Bad secret.' });
  const { order_id, status, images_b64, error } = req.body || {};
  if (!order_id) return res.status(400).json({ error: 'order_id required.' });
  const order = await getOrder(order_id);
  if (!order) return res.status(404).json({ error: 'Order not found.' });
  if (order.status === 'ready' && order.result_paths?.length) {
    scheduleKaggleAdvance('callback-idempotent');
    return res.json({ ok: true, idempotent: true }); // callback retry
  }
  try {
    if (status !== 'ready' && (isHeldKaggleOrder(order) || order.kaggle_manual_hold)) {
      // Stale kernel version (re-held after URL expiry / manual hold):
      // its failure must not fail the order or delete protected selfies.
      await logEvent(order_id, 'stale_callback_ignored', `${provider}: ${error || 'failure'} (order held, selfies preserved)`);
      return res.json({ ok: true, stale: true });
    }
    if (status !== 'ready' || !Array.isArray(images_b64) || !images_b64.length) {
      await logEvent(order_id, 'generation_failed', `${provider}: ${error || 'no images returned'}`);
      await updateOrder(order_id, { status: 'failed',
        error: `Generation failed. Your selfies were deleted for privacy — please create a new order and re-upload, or contact support for a refund. ${error || ''}`.slice(0, 500) });
      await deleteSelfies(order_id);
      scheduleKaggleAdvance('callback-failed');
      return res.json({ ok: true });
    }
    if (!supabase) return res.status(503).json({ error: 'Supabase not configured.' });
    const resultPaths = [];
    for (const b64 of images_b64.slice(0, PACK_SIZE)) {
      const img = Buffer.from(String(b64).replace(/^data:image\/\w+;base64,/, ''), 'base64');
      const filePath = `${order_id}/headshot-${resultPaths.length + 1}.jpg`;
      const { error: upErr } = await supabase.storage.from('results')
        .upload(filePath, img, { contentType: 'image/jpeg', upsert: true });
      if (upErr) throw upErr;
      await supabase.from('results').insert({ order_id, storage_path: filePath });
      resultPaths.push(filePath);
    }
    await logEvent(order_id, 'generation_succeeded',
      `${provider} mode=${normalizeGenerationMode(order.generation_mode)}: ${resultPaths.length}/${PACK_SIZE} headshots delivered`);
    const ready = await updateOrder(order_id, { status: 'ready',
      result_paths: resultPaths, error: null, generation_provider: provider });
    await deleteSelfies(order_id);
    await sendReadyEmail(ready);
    scheduleKaggleAdvance('callback-ready');
    res.json({ ok: true, delivered: resultPaths.length });
  } catch (e) {
    console.error(`[${provider}/callback]`, e);
    res.status(500).json({ error: 'Callback processing failed.' });
  }
}
app.post('/api/modal/callback', express.json({ limit: '30mb' }),
  (req, res) => handleGenerationCallback('modal', req, res));
app.post('/api/kaggle/callback', express.json({ limit: '30mb' }),
  (req, res) => handleGenerationCallback('kaggle', req, res));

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
        if (session.metadata?.unlock === '1') {
          await logEvent(orderId, 'unlocked', `Stripe unlock completed, ${session.amount_total ?? PRICE_CENTS} cents`);
          const unlocked = await updateOrder(orderId, { unlocked: true, unlock_kind: 'stripe', amount_cents: PRICE_CENTS, stripe_session_id: session.id,
            status: ['generating','ready','failed'].includes(existing.status) ? existing.status : 'paid' });
          if (unlocked && !['generating','ready','failed'].includes(existing.status)) await triggerGeneration(unlocked);
          return res.json({ received: true });
        }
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

// Country-only geo hint for language auto-pick (no IP stored/returned).
app.get('/api/geo', rateLimit(60, 60_000), (req, res) => {
  const raw = req.headers['cf-ipcountry'] || req.headers['x-vercel-ip-country'] || req.headers['x-country-code'] || req.headers['x-geo-country'] || '';
  const country = /^[A-Za-z]{2}$/.test(String(raw)) ? String(raw).toUpperCase() : null;
  res.set('Cache-Control', 'private, no-store');
  res.json({ country });
});

app.get('/api/health', (req, res) => {
  res.json({
    ok: true,
    supabase: Boolean(supabase),
    stripe: Boolean(stripe),
    generation: modalReady ? 'modal:SDXL-LoRA' : kaggleReady ? 'kaggle:SDXL-LoRA' : cloudflareReady ? CF_MODEL : 'queued (no provider configured)',
    generationProvider,
    modalConfigured: modalReady,
    kaggleConfigured: kaggleReady,
    kaggleTimeoutSec: 5400,
    kaggleSignedUrlTtlSec: KAGGLE_SIGNED_URL_TTL_SEC,
    kaggleSerialized: true,
    cloudflareConfigured: cloudflareReady,
    packSize: PACK_SIZE,
    generationModes: ALLOWED.generation_mode,
    demoMode: !supabase || !stripe || !generationReady,
    emailDelivery: Boolean(process.env.RESEND_API_KEY && process.env.EMAIL_FROM),
    authConfigured: Boolean(supabase),
    priceCents: PRICE_CENTS,
  });
});

const idempotencyKeys = new Map(); // key -> {orderId, at}
async function findIdempotentOrder(req, email) {
  const key = String(req.headers['idempotency-key'] || req.body?.client_request_id || '').slice(0, 80);
  if (!key) return { key: '', existing: null };
  const hit = idempotencyKeys.get(key);
  if (hit && Date.now() - hit.at < 24 * 60 * 60 * 1000) {
    const existing = await getOrder(hit.orderId);
    if (existing) return { key, existing };
  }
  if (supabase && email) {
    const { data } = await supabase.from('orders').select('*').eq('email', email)
      .order('created_at', { ascending: false }).limit(20);
    const existing = (data || []).map(hydrateOrder).find((o) => o.client_request_id === key);
    if (existing) { idempotencyKeys.set(key, { orderId: existing.id, at: Date.now() }); return { key, existing }; }
  }
  return { key, existing: null };
}
function rememberIdempotent(key, orderId) { if (key) idempotencyKeys.set(key, { orderId, at: Date.now() }); }

app.post('/api/orders', requireAuth, rateLimit(10, 60_000), async (req, res) => {
  const { style = 'corporate', background = 'studio gray', outfit = 'business suit', presentation, generation_mode = 'lora', generationMode, legal_accepted, legal_version } = req.body || {};
  const mode = generationMode || generation_mode;
  // Logged-in orders are linked to the account and use the account email.
  const email = req.user.email; // account email only; no email field in UI
  if (!email || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({ error: 'A valid email is required.' });
  }
  if (!ALLOWED.style.includes(style) || !ALLOWED.background.includes(background) || !ALLOWED.outfit.includes(outfit)) {
    return res.status(400).json({ error: 'Invalid style, background or outfit.' });
  }
  if (!ALLOWED.presentation.includes(presentation)) {
    return res.status(400).json({ error: 'Please select how you present: man, woman, or non-binary.' });
  }
  if (legal_accepted !== true) {
    return res.status(400).json({ error: 'Please agree to the Terms of Service and Privacy Policy before generating.' });
  }
  if (!ALLOWED.generation_mode.includes(mode)) {
    return res.status(400).json({ error: 'Please choose a generation mode: LoRA training or Face + Head tower.' });
  }
  if (await accountLimitReached(req)) return res.status(429).json({ error: 'Daily limit reached for this account. Please try again tomorrow or contact support.' });
  const { key: idemKey, existing: idemExisting } = await findIdempotentOrder(req, email);
  if (idemExisting) return res.status(200).json({ order: { ...idemExisting, email: maskEmail(idemExisting.email) }, idempotent: true });
  const order = {
    id: crypto.randomUUID(),
    email,
    client_request_id: idemKey || null,
    ip_hash: ipHash(req),
    user_id: req.user?.id || null,
    style,
    background,
    outfit,
    presentation,
    generation_mode: mode,
    legal_accepted_at: new Date().toISOString(),
    legal_version: String(legal_version || LEGAL_VERSION).slice(0, 32),
    status: 'created',
    amount_cents: PRICE_CENTS,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };
  try {
    await saveOrder(order); rememberIdempotent(idemKey, order.id);
    await logEvent(order.id, 'order_created', `${email} ${style}/${background}/${outfit}/${presentation}/mode=${mode}${req.user ? ' (logged in)' : ''}`);
    res.status(201).json({ order: { ...order, email: maskEmail(order.email) } });
  } catch (err) {
    console.error('[orders] create failed:', err.code || '', err.message, err.details || '', err.hint || '');
    res.status(500).json({ error: 'Could not create order.' });
  }
});

// Guest funnel: no login, email for delivery, 1 free preview + blurred rest.
// Registered delivery emails must log in (guestEmailGate); preview-limit
// exemption is verified-admin-session only. optionalAuth runs first so
// req.user is trustworthy; absent/invalid token = normal guest.
// Delivery-email account check for the guest funnel UI. Boolean only,
// per-IP rate limited (own bucket), minimum response time so registered
// vs not is not trivially timing-distinguishable beyond the boolean the
// user explicitly asked to show.
const emailCheckBuckets = new Map();
function emailCheckRateLimit(req, res, next) {
  const now = Date.now(), windowMs = 60_000, max = 15;
  const hits = (emailCheckBuckets.get(clientIp(req)) || []).filter((t) => now - t < windowMs);
  if (hits.length >= max) return res.status(429).json({ error: 'Too many requests. Please wait a minute and try again.' });
  hits.push(now); emailCheckBuckets.set(clientIp(req), hits);
  if (emailCheckBuckets.size > 10000) emailCheckBuckets.clear();
  next();
}
app.post('/api/guest/email-check', optionalAuth, emailCheckRateLimit, async (req, res) => {
  const started = Date.now();
  const email = String(req.body?.email || '').trim().toLowerCase();
  let registered = false;
  if (email && email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    // Logged in as that same user: not a blocker for them.
    const verifiedEmail = String(req.user?.email || '').trim().toLowerCase();
    registered = verifiedEmail === email ? false : (await findRegisteredUser(email)).registered;
  }
  const wait = 120 - (Date.now() - started);
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  res.json({ registered });
});

app.post('/api/guest/orders', optionalAuth, rateLimit(5, 60_000), async (req, res) => {
  const { email: rawEmail, style = 'corporate', background = 'studio gray', outfit = 'business suit', presentation, generation_mode = 'lora', generationMode, legal_accepted, legal_version } = req.body || {};
  const mode = generationMode || generation_mode;
  const email = String(rawEmail || '').trim().toLowerCase();
  if (!email || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'A valid email for delivery is required.' });
  if (!ALLOWED.style.includes(style) || !ALLOWED.background.includes(background) || !ALLOWED.outfit.includes(outfit)) return res.status(400).json({ error: 'Invalid style, background or outfit.' });
  if (!ALLOWED.presentation.includes(presentation)) return res.status(400).json({ error: 'Please select how you present: man, woman, or non-binary.' });
  if (legal_accepted !== true) return res.status(400).json({ error: 'Please agree to the Terms of Service and Privacy Policy before generating.' });
  if (!ALLOWED.generation_mode.includes(mode)) return res.status(400).json({ error: 'Please choose a generation mode: LoRA training or Face + Head tower.' });
  const gate = await guestEmailGate(req, email);
  if (gate.blocked) return res.status(409).json(EMAIL_REGISTERED_ERROR);
  const { key: idemKey, existing: idemExisting } = await findIdempotentOrder(req, email);
  if (idemExisting) { const token = guestToken(idemExisting.id);
    return res.status(200).json({ order: { ...idemExisting, email: maskEmail(idemExisting.email) }, token, accessUrl: `${APP_URL}/?order=${idemExisting.id}&token=${token}`, idempotent: true }); }
  if (!guestAbuseCheck(req, email, gate.exempt)) return res.status(429).json({ error: 'Free preview limit reached for today. Please log in or try again tomorrow.' });
  if ((await guestGeneratedCount(email, gate.exempt)) >= 3) return res.status(429).json({ error: 'Free preview limit reached for this email today.' });
  if ((await guestIpGeneratedCount(req, gate.exempt)) >= 3) return res.status(429).json({ error: 'Free preview limit reached for today. Please log in or try again tomorrow.' });
  // Verified same-email user: link the order to their account.
  const order = { id: crypto.randomUUID(), email, client_request_id: idemKey || null, user_id: gate.sameUser ? req.user.id : null, guest: true, unlocked: false, ip_hash: ipHash(req),
    style, background, outfit, presentation, generation_mode: mode,
    legal_accepted_at: new Date().toISOString(), legal_version: String(legal_version || LEGAL_VERSION).slice(0,32),
    status: 'created', amount_cents: PRICE_CENTS, created_at: new Date().toISOString(), updated_at: new Date().toISOString() };
  try {
    await saveOrder(order); rememberIdempotent(idemKey, order.id);
    await logEvent(order.id, 'guest_order_created', `${maskEmail(email)} ${style}/${background}/${outfit}/${presentation}/mode=${mode}`);
    const token = guestToken(order.id);
    const accessUrl = `${APP_URL}/?order=${order.id}&token=${token}`;
    await sendGuestEmail(order, 'Your HeadshotProMax free preview link',
      `We are generating your headshots. Your first headshot is free; unlock the remaining 7 for $20. Keep this private link to view them: ${accessUrl}`);
    res.status(201).json({ order: { ...order, email: maskEmail(order.email) }, token, accessUrl });
  } catch (err) { console.error('[guest] create failed', err.message); res.status(500).json({ error: 'Could not create order.' }); }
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
    await logEvent(order.id, 'uploaded', `${paths.length} selfies`);
    res.json({ ok: true, uploaded: paths.length, demoMode: !supabase });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Upload failed. Please try again.' });
  }
});

app.post('/api/orders/:id/checkout', optionalAuth, rateLimit(20, 60_000), async (req, res) => {
  const order = await getOrder(req.params.id);
  if (!order) return res.status(404).json({ error: 'Order not found.' });
  // Idempotent checkout: retry/refresh after payment returns the same order
  // page instead of erroring or creating a duplicate generation.
  if (['paid', 'queued_for_generation', 'generating', 'ready'].includes(order.status)) {
    const token = order.guest ? guestToken(order.id) : '';
    return res.json({ url: `${APP_URL}/?order=${order.id}${token ? `&token=${token}` : ''}`, idempotent: true });
  }
  if (!order.upload_paths || order.upload_paths.length < 6) {
    return res.status(400).json({ error: 'Upload at least 6 selfies before checkout.' });
  }
  if (order.guest && !order.unlocked) {
    // Guest free preview: generate now, first result free, rest blurred.
    if (!validGuestToken(order.id, req.body?.token || req.query.token)) return res.status(403).json({ error: 'Invalid guest access link.' });
    // Registered delivery email: only a verified session for that same
    // email may proceed (UI check can't be bypassed here). Verified admin
    // session is exempt from the preview limit; typed email never is.
    const gate = await guestEmailGate(req, order.email);
    if (gate.blocked) return res.status(409).json(EMAIL_REGISTERED_ERROR);
    // Enforce at generation start too (orders created earlier in bulk
    // can't bypass), then record: only generating/generated previews
    // count toward 3/day.
    if (!guestAbuseCheck(req, order.email, gate.exempt) || (await guestGeneratedCount(order.email, gate.exempt)) >= 3 || (await guestIpGeneratedCount(req, gate.exempt)) >= 3) {
      return res.status(429).json({ error: 'Free preview limit reached for this email today.' });
    }
    guestAbuseRecord(req, order.email, order.id, gate.exempt);
    try {
      await logEvent(order.id, 'guest_preview_started', 'Guest free preview generation');
      const started = await updateOrder(order.id, { status: 'paid', ip_hash: ipHash(req),
        ...(gate.sameUser ? { user_id: req.user.id } : {}),
        ...(gate.exempt ? { amount_cents: 0, checkout_kind: 'admin', unlocked: true, unlock_kind: 'admin', stripe_session_id: `admin:${order.id}` }
          : { amount_cents: PRICE_CENTS, checkout_kind: 'guest_preview', stripe_session_id: `guest:${order.id}` }) });
      triggerGeneration(started).catch(async (err) => { await updateOrder(order.id, { status: 'queued_for_generation', error: String(err.message || err) }).catch(() => {}); });
      return res.json({ url: `${APP_URL}/?order=${order.id}&token=${guestToken(order.id)}`, guestPreview: true });
    } catch (err) { console.error('[guest] preview failed', err); return res.status(500).json({ error: 'Could not start generation.' }); }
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
  if (req.user && await accountLimitReached(req)) return res.status(429).json({ error: 'Daily limit reached for this account. Please try again tomorrow or contact support.' });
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

app.post('/api/orders/:id/unlock', rateLimit(5, 60_000), optionalAuth, async (req, res) => {
  const order = await getOrder(req.params.id);
  if (!order) return res.status(404).json({ error: 'Order not found.' });
  if (!order.guest) return res.status(409).json({ error: 'This order is not a guest preview.' });
  if (order.unlocked) return res.json({ ok: true, unlocked: true, url: `${APP_URL}/?order=${order.id}&token=${guestToken(order.id)}` });
  const isAdmin = (req.user?.email || '').trim().toLowerCase() === ADMIN_EMAIL;
  if (!isAdmin && !validGuestToken(order.id, req.body?.token || req.query.token)) return res.status(403).json({ error: 'Invalid guest access link.' });
  if (isAdmin || !stripe) {
    // Demo/admin unlock until Stripe keys are configured.
    await updateOrder(order.id, { unlocked: true, unlock_kind: isAdmin ? 'admin' : 'demo' });
    await logEvent(order.id, 'unlocked', isAdmin ? 'Admin unlock' : 'Demo unlock (Stripe unconfigured)');
    return res.json({ ok: true, unlocked: true, demoMode: !stripe && !isAdmin, url: `${APP_URL}/?order=${order.id}&token=${guestToken(order.id)}&unlocked=1` });
  }
  try {
    const session = await stripe.checkout.sessions.create({ mode: 'payment', customer_email: order.email,
      line_items: [{ quantity: 1, price_data: { currency: 'usd', unit_amount: PRICE_CENTS,
        product_data: { name: 'HeadshotProMax — Unlock 7 Headshots', description: 'Unlock the remaining 7 AI headshots from your free preview pack' } } }],
      metadata: { order_id: order.id, unlock: '1' },
      success_url: `${APP_URL}/?order=${order.id}&token=${guestToken(order.id)}&unlocked=1`,
      cancel_url: `${APP_URL}/?order=${order.id}&token=${guestToken(order.id)}&canceled=1` });
    await logEvent(order.id, 'unlock_checkout_started', `Stripe session created, ${PRICE_CENTS} cents`);
    res.json({ url: session.url });
  } catch (err) { console.error(err); res.status(500).json({ error: 'Could not start checkout.' }); }
});

// Stable same-origin result URLs for everyone (no expiring signed URLs,
// which defeated every cache). Locked guests get server-blurred variants;
// unblurred bytes are never sent to them. ?v=locked|full separates the
// variants so each is safely immutable on device.
export function resultImageUrl(order, i, token = '') {
  const locked = isLockedGuest(order) && i > 0;
  const q = new URLSearchParams({ v: locked ? 'locked' : 'full' });
  if (token) q.set('token', token);
  return `/api/orders/${order.id}/results/${i}/image?${q}`;
}
app.get('/api/orders/:id/results/:index/image', rateLimit(120, 60_000), optionalAuth, async (req, res) => {
  const order = await getOrder(req.params.id);
  const idx = Number(req.params.index);
  if (!order || !order.result_paths?.[idx]) return res.status(404).json({ error: 'Result not found.' });
  const locked = isLockedGuest(order) && idx > 0;
  const owns = req.user && (order.user_id === req.user.id
    || (order.email || '').toLowerCase() === (req.user.email || '').toLowerCase()
    || (req.user.email || '').trim().toLowerCase() === ADMIN_EMAIL);
  if (!owns && !validGuestToken(order.id, req.query.token)) {
    return res.status(403).json({ error: 'Invalid guest access link.' });
  }
  // Immutable per variant: ETag revalidation answers 304 without touching
  // storage; browsers/SW/IndexedDB normally serve it with no request at all.
  const etag = `"${crypto.createHash('sha256')
    .update(`${order.result_paths[idx]}:${locked ? 'locked' : 'full'}`).digest('hex').slice(0, 32)}"`;
  res.set({ 'Cache-Control': 'private, max-age=31536000, immutable', ETag: etag });
  if (req.headers['if-none-match'] === etag) return res.status(304).end();
  if (!supabase) return res.status(503).json({ error: 'Storage not configured.' });
  const { data, error } = await supabase.storage.from('results').download(order.result_paths[idx]);
  if (error || !data) return res.status(404).json({ error: 'Result not found.' });
  let buf = Buffer.from(await data.arrayBuffer());
  if (locked) buf = await sharp(buf).resize(240).blur(18).jpeg({ quality: 60 }).toBuffer();
  res.set({ 'Content-Type': 'image/jpeg', 'Content-Length': buf.length });
  res.send(buf);
});

app.post('/api/orders/:id/retry', rateLimit(3, 60_000), async (req, res) => {
  const order = await getOrder(req.params.id);
  if (!order) return res.status(404).json({ error: 'Order not found.' });
  if (order.status !== 'failed' || !order.stripe_session_id) return res.status(409).json({ error: 'Only a failed paid order can be retried.' });
  if (!order.upload_paths?.length) return res.status(409).json({ error: 'Your selfies were deleted after generation for privacy, so this order cannot be retried. Please create a new order and re-upload, or contact support for a refund.' });
  await logEvent(order.id, 'retry_requested', 'Customer retried failed generation');
  try { await updateOrder(order.id, { status: 'paid', result_paths: [], retry: true, generation_provider: null, kaggle_kernel: null, kaggle_pushed_at: null, kaggle_queued_at: null }); const o = await triggerGeneration(await getOrder(order.id)); res.json({ status: o.status }); }
  catch(e){ console.error('[retry]',e); res.status(500).json({ error: 'Retry failed. Please contact support.' }); }
});

app.get('/api/orders/:id', rateLimit(120, 60_000), async (req, res) => {
  let order = await getOrder(req.params.id);
  if (!order) return res.status(404).json({ error: 'Order not found.' });
  order = await failIfStale(order).catch(() => order);
  try {
    if (isHeldKaggleOrder(order)) {
      // Held in our Kaggle queue: advance if the slot freed (e.g. callback
      // landed while this server was redeploying), then re-read status.
      await advanceKaggleQueue('order-poll', { force: true });
      order = await getOrder(order.id).catch(() => null) || order;
    } else if (order.status === 'queued_for_generation' && generationReady && order.stripe_session_id && !polling.has(order.id)) {
      // Orders queued before a provider was configured start once one is.
      polling.add(order.id);
      try { order = await triggerGeneration(order); } finally { polling.delete(order.id); }
    } else {
      advanceKaggleQueue('order-poll').catch(() => {}); // throttled
    }
  } catch (err) { console.error('[poll]', err); }

  let results = [];
  if (order.status === 'ready' && order.result_paths?.length) {
    const token = req.query.token || '';
    results = order.result_paths.map((p, i) => ({ path: `result-${i + 1}`,
      locked: isLockedGuest(order) && i > 0,
      url: resultImageUrl(order, i, order.guest ? token : '') }));
  }
  res.json({
    order: {
      id: order.id,
      email: maskEmail(order.email),
      style: order.style,
      background: order.background,
      outfit: order.outfit,
      presentation: order.presentation || null, generation_mode: normalizeGenerationMode(order.generation_mode),
      selfies_deleted: Boolean(order.selfies_deleted_at), guest: Boolean(order.guest), unlocked: Boolean(order.unlocked), locked: isLockedGuest(order),
      status: order.status, display_status: displayStatus(order),
      amount_cents: order.amount_cents,
      created_at: order.created_at,
    },
    results,
    generationConfigured: generationReady,
    generationProvider: order.generation_provider || generationProvider,
  });
});

// ---------- My creations (own orders only) ----------
app.get('/api/my/orders', rateLimit(60, 60_000), requireAuth, async (req, res) => {
  try {
    // All statuses (created/paid/queued/generating/ready/failed) are returned
    // so pending creations show immediately. Admin sees every order (incl.
    // guest/test orders created under another email or no user_id, which
    // otherwise never appear in admin My creations); others see only their own.
    const isAdmin = (req.user.email || '').trim().toLowerCase() === ADMIN_EMAIL;
    let orders = [];
    if (supabase) {
      let query = supabase.from('orders').select('*');
      if (!isAdmin) query = query.or(`user_id.eq.${req.user.id},email.eq.${req.user.email}`);
      const { data, error } = await query.order('created_at', { ascending: false }).limit(100);
      if (error) throw error;
      orders = (data || []).map(hydrateOrder);
    } else {
      orders = [...demoOrders.values()].filter((o) => isAdmin || o.user_id === req.user.id || o.email === req.user.email)
        .sort((a,b)=>String(b.created_at).localeCompare(String(a.created_at)));
    }
    // Only real orders: hide empty created/checkout test orders (no selfies
    // uploaded, never paid), dedupe by id, and collapse duplicate
    // guest/test orders (same email+mode+style+status within 6h, newest kept).
    // Real paid orders are never collapsed.
    const seenIds = new Set(); const seenDup = new Map();
    orders = orders.filter((o) => {
      if (seenIds.has(o.id)) return false; seenIds.add(o.id);
      const uploads = o.upload_paths?.length || 0;
      if (['created', 'checkout_started', 'uploaded'].includes(o.status) && !o.result_paths?.length) return false;
      const isTestLike = o.guest || ['admin', 'guest_preview', 'demo'].includes(o.checkout_kind);
      if (isTestLike && o.status !== 'ready') {
        const key = [o.email, normalizeGenerationMode(o.generation_mode), o.style, o.background, o.outfit, o.status].join('|');
        const keptAt = seenDup.get(key);
        const at = Date.parse(o.created_at) || 0;
        if (keptAt && Math.abs(keptAt - at) < 6 * 60 * 60 * 1000) return false;
        seenDup.set(key, at);
      }
      return true;
    });
    orders = await Promise.all(orders.map((o) => failIfStale(o).catch(() => o)));
    advanceKaggleQueue('my-orders').catch(() => {}); // throttled, fire-and-forget
    const out = [];
    for (const o of orders) {
      let results = [];
      if (o.result_paths?.length) {
        results = o.result_paths.map((path, i) => ({ path: `result-${i + 1}`,
          locked: isLockedGuest(o) && i > 0,
          url: resultImageUrl(o, i, o.guest ? guestToken(o.id) : '') }));
      }
      out.push({ id: o.id, email: o.email, status: o.status, display_status: displayStatus(o), style: o.style,
        background: o.background, outfit: o.outfit, presentation: o.presentation || null, generation_mode: normalizeGenerationMode(o.generation_mode), amount_cents: o.amount_cents,
        uploads: o.upload_paths?.length || 0, selfies_deleted: Boolean(o.selfies_deleted_at), guest: Boolean(o.guest), unlocked: Boolean(o.unlocked), locked: isLockedGuest(o), results,
        created_at: o.created_at, updated_at: o.updated_at });
    }
    res.json({ orders: out, admin_view: isAdmin });
  } catch (err) {
    console.error('[my/orders]', err.code || '', err.message);
    res.status(500).json({ error: 'Could not load your creations.' });
  }
});


// Failure policy: selfies are deleted, so a failed order cannot be
// replayed/regenerated. User options: support ticket or refund request;
// a new attempt means a new order with re-uploaded selfies.
app.post('/api/orders/:id/refund-request', rateLimit(5, 60_000), optionalAuth, async (req, res) => {
  const order = await getOrder(req.params.id);
  if (!order) return res.status(404).json({ error: 'Order not found.' });
  if (order.status !== 'failed') return res.status(409).json({ error: 'Refunds can be requested when generation fails. For anything else, please file a support ticket.' });
  await updateOrder(order.id, { refund_status: 'requested', refund_requested_at: new Date().toISOString() });
  await logEvent(order.id, 'refund_requested', `Refund requested for failed generation (${maskEmail(order.email)})`);
  try {
    await storeTicket({ id: crypto.randomUUID(), email: order.email, user_id: req.user?.id || order.user_id || null,
      subject: 'Refund request — generation failed', order_id: order.id,
      message: 'Generation failed and my selfies were deleted, so it cannot be replayed. I request a refund to my original payment method.', status: 'open', created_at: new Date().toISOString() });
  } catch (e) { console.error('[refund] ticket store failed', e.message); }
  res.json({ ok: true, refund_status: 'requested', message: 'Refund requested. We will refund to your original payment method if you paid; admin/free orders have no charge to refund.' });
});

// Admin refund action: real Stripe refund when configured and the order has
// a Stripe Checkout session; otherwise records the decision as a placeholder.
app.post('/api/admin/orders/:id/refund', rateLimit(20, 60_000), requireAdmin, async (req, res) => {
  const order = await getOrder(req.params.id);
  if (!order) return res.status(404).json({ error: 'Order not found.' });
  const sid = order.stripe_session_id || '';
  if (stripe && sid.startsWith('cs_')) {
    try {
      const session = await stripe.checkout.sessions.retrieve(sid);
      if (!session.payment_intent) return res.status(409).json({ error: 'No payment found for this order.' });
      const refund = await stripe.refunds.create({ payment_intent: session.payment_intent });
      await updateOrder(order.id, { refund_status: `refunded:${refund.id}` });
      await logEvent(order.id, 'refund_issued', `Stripe refund ${refund.id}`);
      return res.json({ ok: true, refund_status: 'refunded', refund_id: refund.id });
    } catch (e) {
      console.error('[admin/refund]', e.message);
      return res.status(502).json({ error: `Stripe refund failed: ${e.message}`.slice(0, 300) });
    }
  }
  await updateOrder(order.id, { refund_status: 'approved_manual' });
  await logEvent(order.id, 'refund_approved_manual', 'No Stripe payment on this order (admin/demo/unconfigured); refund marked approved for manual handling');
  res.json({ ok: true, refund_status: 'approved_manual', message: 'No Stripe payment found (admin/free/demo or Stripe unconfigured). Marked approved for manual handling.' });
});

// Delete a creation: results + any remaining selfies + order row.
// Active generations are blocked so a late callback cannot resurrect it.
app.delete('/api/my/orders/:id', rateLimit(20, 60_000), requireAuth, async (req, res) => {
  try {
    const order = await getOrder(req.params.id);
    if (!order) return res.status(404).json({ error: 'Creation not found.' });
    const owns = order.user_id === req.user.id || (order.email || '').toLowerCase() === (req.user.email || '').toLowerCase();
    if (!owns) return res.status(404).json({ error: 'Creation not found.' });
    if (['paid', 'queued_for_generation', 'generating'].includes(order.status)) {
      return res.status(409).json({ error: 'This creation is still generating. Delete it once it finishes or fails.' });
    }
    if (supabase) {
      const { data: rfiles } = await supabase.storage.from('results').list(order.id);
      const rpaths = [...new Set([...(order.result_paths || []), ...(rfiles || []).map((f) => `${order.id}/${f.name}`)])];
      if (rpaths.length) await supabase.storage.from('results').remove(rpaths);
      const { data: sfiles } = await supabase.storage.from('selfies').list(order.id);
      const spaths = (sfiles || []).map((f) => `${order.id}/${f.name}`);
      if (spaths.length) await supabase.storage.from('selfies').remove(spaths);
      await supabase.from('results').delete().eq('order_id', order.id);
      await supabase.from('uploads').delete().eq('order_id', order.id);
      const { error } = await supabase.from('orders').delete().eq('id', order.id);
      if (error) throw error;
    } else {
      demoOrders.delete(order.id);
    }
    guestAbuseRelease(order.id); // deleted previews don't count toward 3/day
    await logEvent(null, 'creation_deleted', `order ${order.id} deleted by owner`).catch(() => {});
    res.json({ ok: true, deleted: order.id });
  } catch (err) {
    console.error('[my/orders/delete]', err.code || '', err.message);
    res.status(500).json({ error: 'Could not delete this creation. Please try again or contact support.' });
  }
});

// ---------- Support tickets ----------
// Primary store: public.support_tickets (see supabase/schema.sql). Until that
// table is created in Supabase, fall back to generation_logs rows with
// event='support_ticket' so no ticket is ever lost.
const isMissingTable = (e) => e && (e.code === '42P01' || e.code === 'PGRST205' || /support_tickets/.test(e.message || ''));
async function storeTicket(t) {
  demoTickets.unshift(t);
  if (!supabase) return 'memory';
  const { data, error } = await supabase.from('support_tickets')
    .insert({ id: t.id, email: t.email, user_id: t.user_id, subject: t.subject,
      message: t.message, order_id: t.order_id, status: 'open' })
    .select('id,status,created_at').single();
  if (!error) { Object.assign(t, data); return 'support_tickets'; }
  if (!isMissingTable(error)) throw error;
  const detail = JSON.stringify({ id: t.id, email: t.email, user_id: t.user_id, subject: t.subject,
    order_id: t.order_id, message: t.message }).slice(0, 4000);
  const log = await supabase.from('generation_logs')
    .insert({ order_id: null, event: 'support_ticket', detail });
  if (log.error) throw log.error;
  return 'fallback_log';
}
async function listTickets() {
  if (!supabase) return demoTickets.map(t=>({ replies: [], ...t }));
  const { data, error } = await supabase.from('support_tickets')
    .select('*').order('created_at', { ascending: false }).limit(200);
  const logs = await supabase.from('generation_logs').select('*')
    .in('event', ['support_ticket', 'support_ticket_status', 'support_ticket_reply'])
    .order('created_at', { ascending: false }).limit(800);
  const byId = new Map();
  if (!error) for (const t of data || []) byId.set(t.id, { replies: [], ...t, replies: Array.isArray(t.replies) ? t.replies : [] });
  else if (!isMissingTable(error)) throw error;
  if (!logs.error) for (const row of [...(logs.data || [])].reverse()) {
    try {
      const d = JSON.parse(row.detail || '{}');
      if (row.event === 'support_ticket' && d.id && !byId.has(d.id)) {
        byId.set(d.id, { id: d.id, email: d.email, user_id: d.user_id || null, subject: d.subject, message: d.message,
          order_id: d.order_id || null, status: 'open', replies: [], created_at: row.created_at });
      } else if (row.event === 'support_ticket_status' && byId.has(d.id)) {
        byId.get(d.id).status = d.status;
      } else if (row.event === 'support_ticket_reply' && byId.has(d.id) && d.reply?.message) {
        const t = byId.get(d.id); t.replies = t.replies || [];
        if (!t.replies.some(r=>r.id===d.reply.id)) t.replies.push(d.reply);
      }
    } catch { /* ignore malformed log rows */ }
  }
  const stored = [...byId.values()].sort((a,b)=>String(b.created_at).localeCompare(String(a.created_at)));
  const seen = new Set(stored.map(t=>t.id));
  return [...demoTickets.filter(t=>!seen.has(t.id)).map(t=>({ replies: [], ...t })), ...stored];
}
async function addTicketReply(ticketId, reply) {
  const local = demoTickets.find(t=>t.id===ticketId);
  if (local) { local.replies = local.replies || []; local.replies.push(reply); if (reply.from==='user') local.status='open'; }
  if (!supabase) return 'memory';
  const log = await supabase.from('generation_logs').insert({ order_id: null,
    event: 'support_ticket_reply', detail: JSON.stringify({ id: ticketId, reply }).slice(0,4000) });
  if (log.error) throw log.error;
  if (reply.from==='user') { // reopen on user reply, best effort both stores
    await supabase.from('support_tickets').update({ status:'open', updated_at:new Date().toISOString() }).eq('id',ticketId);
    await supabase.from('generation_logs').insert({ order_id:null, event:'support_ticket_status', detail:JSON.stringify({id:ticketId,status:'open'}) });
  }
  return 'fallback_log';
}
app.post('/api/support/tickets', rateLimit(5, 600_000), optionalAuth, async (req, res) => {
  const email = (req.user?.email || String(req.body?.email || '')).trim().toLowerCase();
  const subject = String(req.body?.subject || '').trim().slice(0, 120);
  const message = String(req.body?.message || '').trim().slice(0, 4000);
  const orderId = String(req.body?.order_id || '').trim().slice(0, 64) || null;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'A valid email is required so we can reply.' });
  if (subject.length < 3) return res.status(400).json({ error: 'Please add a short subject.' });
  if (message.length < 10) return res.status(400).json({ error: 'Please describe the problem (at least 10 characters).' });
  const ticket = { id: crypto.randomUUID(), email, user_id: req.user?.id || null,
    subject, message, order_id: orderId, status: 'open', created_at: new Date().toISOString() };
  try {
    const stored = await storeTicket(ticket);
    console.log(`[support] ticket ${ticket.id} from ${maskEmail(email)} stored=${stored}`);
    res.status(201).json({ ticket: { id: ticket.id, status: 'open', created_at: ticket.created_at }, stored });
  } catch (err) {
    console.error('[support] create failed', err.code || '', err.message);
    res.status(500).json({ error: 'Could not send your ticket. Please try again.' });
  }
});
app.get('/api/support/tickets', rateLimit(30, 60_000), requireAuth, async (req, res) => {
  try {
    const all = await listTickets();
    res.json({ tickets: all.filter(t => t.user_id === req.user.id || t.email === req.user.email) });
  } catch (err) { console.error('[support] list mine', err.message); res.status(500).json({ error: 'Could not load your tickets.' }); }
});
app.get('/api/admin/tickets', rateLimit(30, 60_000), requireAdmin, async (req, res) => {
  try { res.json({ tickets: await listTickets() }); }
  catch (err) { console.error('[admin/tickets]', err.message); res.status(500).json({ error: 'Could not load tickets.' }); }
});
async function setTicketStatus(id, status) {
  const local = demoTickets.find(t => t.id === id);
  if (local) local.status = status;
  if (!supabase) return;
  const { error } = await supabase.from('support_tickets')
    .update({ status, updated_at: new Date().toISOString() }).eq('id', id);
  if (error && isMissingTable(error)) {
    const log = await supabase.from('generation_logs').insert({ order_id: null,
      event: 'support_ticket_status', detail: JSON.stringify({ id, status }) });
    if (log.error) throw log.error;
  } else if (error) throw error;
}
app.patch('/api/admin/tickets/:id', rateLimit(30, 60_000), requireAdmin, async (req, res) => {
  const status = req.body?.status;
  if (!['open', 'closed'].includes(status)) return res.status(400).json({ error: 'Status must be open or closed.' });
  try {
    const all = await listTickets();
    if (!all.some(t => t.id === req.params.id)) return res.status(404).json({ error: 'Ticket not found.' });
    await setTicketStatus(req.params.id, status);
    res.json({ ok: true, id: req.params.id, status });
  } catch (err) { console.error('[admin/tickets] patch', err.message); res.status(500).json({ error: 'Could not update ticket.' }); }
});
app.patch('/api/support/tickets/:id', rateLimit(30, 60_000), requireAuth, async (req, res) => {
  const status = req.body?.status;
  if (!['open', 'closed'].includes(status)) return res.status(400).json({ error: 'Status must be open or closed.' });
  try {
    const all = await listTickets();
    const ticket = all.find(t => t.id === req.params.id && (t.user_id === req.user.id || t.email === req.user.email));
    if (!ticket) return res.status(404).json({ error: 'Ticket not found.' });
    await setTicketStatus(req.params.id, status);
    res.json({ ok: true, id: req.params.id, status });
  } catch (err) { console.error('[support] patch', err.message); res.status(500).json({ error: 'Could not update ticket.' }); }
});

app.post('/api/admin/tickets/:id/reply', rateLimit(30, 60_000), requireAdmin, async (req, res) => {
  const message = String(req.body?.message || '').trim().slice(0, 4000);
  if (message.length < 1) return res.status(400).json({ error: 'Reply cannot be empty.' });
  try {
    const all = await listTickets();
    if (!all.some(t=>t.id===req.params.id)) return res.status(404).json({ error: 'Ticket not found.' });
    const reply = { id: crypto.randomUUID(), from: 'admin', email: ADMIN_EMAIL, message, created_at: new Date().toISOString() };
    await addTicketReply(req.params.id, reply);
    res.status(201).json({ ok: true, reply });
  } catch (err) { console.error('[admin/tickets] reply', err.message); res.status(500).json({ error: 'Could not send reply.' }); }
});
app.post('/api/support/tickets/:id/reply', rateLimit(20, 60_000), requireAuth, async (req, res) => {
  const message = String(req.body?.message || '').trim().slice(0, 4000);
  if (message.length < 1) return res.status(400).json({ error: 'Reply cannot be empty.' });
  try {
    const all = await listTickets();
    const ticket = all.find(t=>t.id===req.params.id && (t.user_id===req.user.id || t.email===req.user.email));
    if (!ticket) return res.status(404).json({ error: 'Ticket not found.' });
    const reply = { id: crypto.randomUUID(), from: 'user', email: req.user.email, message, created_at: new Date().toISOString() };
    await addTicketReply(req.params.id, reply);
    res.status(201).json({ ok: true, reply, status: 'open' });
  } catch (err) { console.error('[support] reply', err.message); res.status(500).json({ error: 'Could not send reply.' }); }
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
        style: o.style, background: o.background, outfit: o.outfit, presentation: o.presentation || null, generation_mode: normalizeGenerationMode(o.generation_mode),
        amount_cents: o.amount_cents,
        admin: o.checkout_kind === 'admin' || isAdminMarker(o.stripe_session_id),
        paid: ['paid','generating','ready','queued_for_generation'].includes(o.status) && Boolean(o.stripe_session_id),
        uploads: o.upload_paths?.length || 0, results: o.result_paths?.length || 0, refund_status: o.refund_status || null, selfies_deleted: Boolean(o.selfies_deleted_at), legal_version: o.legal_version || null,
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
// Style example images: embedded base64 (snapshot push is text-only, binary
// public/assets JPGs never reach GitHub/Render), served as real JPEG URLs.
app.get('/assets/styles/:name.jpg', (req, res) => {
  const data = STYLE_IMAGES[req.params.name];
  if (!data) return res.status(404).send('not found');
  const buf = Buffer.from(data.split(',')[1], 'base64');
  const etag = `"style-${req.params.name}-${buf.length}"`;
  res.set({ 'Content-Type': 'image/jpeg', 'Content-Length': buf.length, ETag: etag,
    'Cache-Control': 'public, max-age=31536000, immutable' });
  if (req.headers['if-none-match'] === etag) return res.status(304).end();
  return res.send(buf);
});
const dist = path.join(__dirname, '..', 'dist');
if (fs.existsSync(dist)) {
  app.use(express.static(dist, {
    setHeaders(res, filePath) {
      if (filePath.endsWith('sw.js') || filePath.endsWith('.html')) {
        res.set('Cache-Control', 'no-cache');
      } else if (filePath.includes(`${path.sep}assets${path.sep}`)) {
        res.set('Cache-Control', 'public, max-age=31536000, immutable');
      }
    },
  }));
  app.get('*', (req, res) => {
    res.set('Cache-Control', 'no-cache');
    res.sendFile(path.join(dist, 'index.html'));
  });
}

app.use((err, req, res, next) => {
  console.error(err);
  res.status(400).json({ error: err.message || 'Bad request.' });
});

if (process.argv[1] === fileURLToPath(import.meta.url)) app.listen(PORT, () => {
  console.log(`HeadshotProMax server on :${PORT} (supabase=${Boolean(supabase)}, stripe=${Boolean(stripe)}, generation=${generationProvider})`);
  // Restart/redeploy recovery: push a held Kaggle order if the slot is
  // free. In-flight kernels are untouched (active check above).
  scheduleKaggleAdvance('boot');
});
