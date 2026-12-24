import { useEffect, useMemo, useRef, useState } from 'react';
import { getSupabase } from './supabaseClient.js';
import { STYLE_IMAGES } from './styleImages.js';
import { saveDraft, loadDraft, clearDraft } from './draftStore.js';

function useAuth() {
  const [session, setSession] = useState(null);
  const [supabase, setSupabase] = useState(null);
  const [authLoading, setAuthLoading] = useState(true);
  const [authError, setAuthError] = useState(false);
  useEffect(() => {
    let unsub = null; let cancelled = false;
    getSupabase().then(async (client) => {
      if (cancelled) return;
      if (!client) { setAuthError(true); setAuthLoading(false); return; }
      setSupabase(client);
      const { data } = await client.auth.getSession();
      if (cancelled) return;
      setSession(data.session); setAuthLoading(false);
      const { data: sub } = client.auth.onAuthStateChange((_e, sess) => { setSession(sess); setAuthLoading(false); });
      unsub = () => sub.subscription.unsubscribe();
    });
    return () => { cancelled = true; if (unsub) unsub(); };
  }, []);
  return { session, user: session?.user || null, authLoading, authError, supabase };
}
async function authHeaders(session) {
  return session?.access_token ? { Authorization: `Bearer ${session.access_token}` } : {};
}

// Uniform loading state everywhere: spinner + loading bar.
// progress=null -> indeterminate slide; 0-100 -> determinate fill.
function Loading({ label = 'Loading…', progress = null, compact = false }) {
  const pct = progress == null ? null : Math.max(0, Math.min(100, Math.round(progress)));
  return (
    <div className={`app-loading ${compact ? 'app-loading-compact' : ''}`} role="status" aria-busy="true" aria-live="polite">
      <div className="spinner" aria-hidden="true" />
      <p className="app-loading-text">{label}{pct != null ? ` ${pct}%` : ''}</p>
      <div className="loading-bar" role="progressbar" aria-label={label}
        aria-valuemin={pct != null ? 0 : undefined} aria-valuemax={pct != null ? 100 : undefined} aria-valuenow={pct ?? undefined}>
        <span className={pct != null ? 'loading-fill' : ''} style={pct != null ? { width: `${pct}%` } : undefined} />
      </div>
    </div>
  );
}

// Example portraits are AI-generated fictional people — not real customers.
const STYLES = [
  { id: 'corporate', label: 'Corporate', desc: 'Classic, boardroom-ready', img: STYLE_IMAGES.corporate, alt: 'AI example of the Corporate style: fictional woman in a navy suit' },
  { id: 'creative', label: 'Creative', desc: 'Relaxed, modern, expressive', img: STYLE_IMAGES.creative, alt: 'AI example of the Creative style: fictional man in a black turtleneck' },
  { id: 'linkedin', label: 'LinkedIn', desc: 'Clean profile-photo look', img: STYLE_IMAGES.linkedin, alt: 'AI example of the LinkedIn style: fictional woman in a smart blazer' },
  { id: 'executive', label: 'Executive', desc: 'Premium, confident, formal', img: STYLE_IMAGES.executive, alt: 'AI example of the Executive style: fictional man in a charcoal suit' },
];
const GENERATION_MODES = [
  { id: 'lora', label: 'LoRA training', badge: 'New poses', desc: 'Trains a mini model on your selfies (~15–25 min). New poses and outfits — identity is learned, so it can drift.' },
  { id: 'face_tower', label: 'Face + Head tower', badge: 'Face preserved · prototype', desc: 'Keeps your face/head from a selfie and generates only clothes + background. Faster, face stays yours — pose and expression come from your selfie, blending may show.' },
];
const BACKGROUNDS = ['studio gray', 'soft white', 'office blur', 'outdoor city', 'warm beige'];
const OUTFITS = ['business suit', 'blazer and shirt', 'smart casual sweater', 'black turtleneck', 'button-down shirt'];

// Elegant illustrated portrait placeholders (no real people's photos).
const TILE_GRADIENTS = [
  ['#dbeafe', '#93c5fd', '#1e3a8a'], ['#fce7f3', '#f9a8d4', '#831843'],
  ['#dcfce7', '#86efac', '#14532d'], ['#fef3c7', '#fcd34d', '#78350f'],
  ['#e0e7ff', '#a5b4fc', '#312e81'], ['#ffe4e6', '#fda4af', '#881337'],
  ['#ccfbf1', '#5eead4', '#134e4a'], ['#f3e8ff', '#d8b4fe', '#581c87'],
  ['#ffedd5', '#fdba74', '#7c2d12'], ['#e2e8f0', '#94a3b8', '#0f172a'],
];

function PortraitTile({ i }) {
  const [bg, mid, dark] = TILE_GRADIENTS[i % TILE_GRADIENTS.length];
  const skin = ['#f1c27d', '#e0ac69', '#c68642', '#8d5524', '#ffdbac'][i % 5];
  const hair = ['#2d2d2d', '#5b3a29', '#8a8d93', '#1a1a1a', '#b07d4f'][i % 5];
  return (
    <svg viewBox="0 0 100 125" className="tile" aria-hidden="true">
      <rect width="100" height="125" fill={bg} />
      <circle cx="50" cy="52" r="34" fill={mid} opacity="0.35" />
      <path d="M14 125c4-26 18-38 36-38s32 12 36 38z" fill={dark} />
      <path d="M42 92l8 14 8-14-8-4z" fill="#fff" opacity="0.9" />
      <circle cx="50" cy="56" r="19" fill={skin} />
      <path d="M31 54c0-14 8-22 19-22s19 8 19 22c0 2-1 3-2 2-3-8-9-11-17-11s-14 3-17 11c-1 1-2 0-2-2z" fill={hair} />
      <circle cx="43" cy="57" r="1.8" fill="#222" />
      <circle cx="57" cy="57" r="1.8" fill="#222" />
      <path d="M43 66c4 4 10 4 14 0" stroke="#222" strokeWidth="2" fill="none" strokeLinecap="round" />
    </svg>
  );
}

function Logo() {
  return (
    <a className="logo" href="/" aria-label="HeadshotProMax — go to home page">
      <svg viewBox="0 0 100 100" width="30" height="30" aria-hidden="true">
        <circle cx="50" cy="38" r="22" fill="#0ea5e9" />
        <path d="M12 92c6-24 20-34 38-34s32 10 38 34z" fill="#1e1b4b" />
      </svg>
      HeadshotPro<span className="logo-max">Max</span>
    </a>
  );
}

// One consistent nav on every page: landing (Home/logo) is always reachable,
// and logged-in users can always reach My creations (and back).
function SiteNav({ user, supabase, landing = false, current = '' }) {
  const path = window.location.pathname;
  return (
    <header className="nav">
      <Logo />
      {landing && (
        <nav className="nav-links" aria-label="On this page">
          <a href="#how">How it works</a>
          <a href="#styles">Styles</a>
          <a href="#pricing">Pricing</a>
          <a href="#faq">FAQ</a>
        </nav>
      )}
      <nav className="nav-auth" aria-label="Main">
        <a className={`btn ${path === '/' && !landing ? 'btn-primary' : 'btn-ghost'}`} href="/" aria-current={landing ? 'page' : undefined}>Home</a>
        {user
          ? <a className={`btn ${current === 'my' ? 'btn-primary' : 'btn-ghost'}`} href="/my" aria-current={current === 'my' ? 'page' : undefined}>My creations</a>
          : <a className="btn btn-ghost" href="/login">Log in</a>}
        <a className={`btn ${current === 'support' ? 'btn-primary' : 'btn-ghost'}`} href="/support" aria-current={current === 'support' ? 'page' : undefined}>Support</a>
        <a className="btn btn-primary" href="/#start">Create</a>
        {user && supabase && (
          <button className="btn btn-ghost nav-logout" onClick={async () => { await supabase.auth.signOut(); window.location.href = '/'; }}>Log out</button>
        )}
      </nav>
    </header>
  );
}

export default function App() {
  const params = new URLSearchParams(window.location.search);
  const [orderId, setOrderId] = useState(params.get('order'));
  const [files, setFiles] = useState([]);
  const [style, setStyle] = useState('corporate');
  const [background, setBackground] = useState(BACKGROUNDS[0]);
  const [outfit, setOutfit] = useState(OUTFITS[0]);
  const [presentation, setPresentation] = useState(''); // required, no default assumption
  const [generationMode, setGenerationMode] = useState('lora');
  const { session, user, supabase } = useAuth();
  const [phase, setPhase] = useState(''); // '' | 'creating' | 'uploading' | 'checkout'
  const [uploadPct, setUploadPct] = useState(0);
  const busy = phase !== '';
  const [error, setError] = useState('');
  const [draftRestored, setDraftRestored] = useState(false);
  const draftLoaded = useRef(false);
  const fileInput = useRef(null);

  const previews = useMemo(() => files.map((f) => URL.createObjectURL(f)), [files]);
  useEffect(() => () => previews.forEach((u) => URL.revokeObjectURL(u)), [previews]);

  // Restore selfies/look saved before login — no re-upload needed.
  useEffect(() => {
    if (window.location.pathname !== '/') { draftLoaded.current = true; return; }
    loadDraft().then((draft) => {
      if (draft) {
        if (draft.files.length) { setFiles(draft.files); setDraftRestored(true); }
        if (STYLES.some((x) => x.id === draft.style)) setStyle(draft.style);
        if (BACKGROUNDS.includes(draft.background)) setBackground(draft.background);
        if (OUTFITS.includes(draft.outfit)) setOutfit(draft.outfit);
        if (['man','woman','non-binary'].includes(draft.presentation)) setPresentation(draft.presentation);
        if (GENERATION_MODES.some((m) => m.id === draft.generationMode)) setGenerationMode(draft.generationMode);
      }
      draftLoaded.current = true;
    });
  }, []);

  // Keep the draft current as they pick photos/look.
  useEffect(() => {
    if (!draftLoaded.current || busy) return;
    const t = setTimeout(() => {
      if (files.length) saveDraft({ files, style, background, outfit, presentation, generationMode });
      else clearDraft();
    }, 300);
    return () => clearTimeout(t);
  }, [files, style, background, outfit, presentation, generationMode, busy]);

  function onPick(e) {
    const picked = [...e.target.files].filter((f) => f.type.startsWith('image/'));
    setError('');
    setFiles((prev) => [...prev, ...picked].slice(0, 12));
    e.target.value = '';
  }

  async function startCheckout() {
    if (busy) return;
    setError('');
    if (files.length < 3) return setError('Please upload at least 3 selfies (3–12 works best).');
    if (!presentation) return setError('Please select how you present — Man, Woman, or Non-binary — so your headshots look like you.');
    if (!user) { await saveDraft({ files, style, background, outfit, presentation, generationMode }); window.location.href = '/login?next=/#start'; return; }
    setPhase('creating');
    try {
      const orderRes = await fetch('/api/orders', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(await authHeaders(session)) },
        body: JSON.stringify({ style, background, outfit, presentation, generation_mode: generationMode }),
      });
      const { order, error: orderError } = await orderRes.json();
      if (!orderRes.ok) throw new Error(orderError || 'Could not create order.');

      setPhase('uploading'); setUploadPct(0);
      const form = new FormData();
      files.forEach((f) => form.append('selfies', f));
      await new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open('POST', `/api/orders/${order.id}/uploads`);
        xhr.upload.onprogress = (e) => { if (e.lengthComputable) setUploadPct((e.loaded / e.total) * 100); };
        xhr.onload = () => {
          let json = {}; try { json = JSON.parse(xhr.responseText || '{}'); } catch {}
          if (xhr.status >= 200 && xhr.status < 300) { setUploadPct(100); resolve(json); }
          else reject(new Error(json.error || 'Upload failed.'));
        };
        xhr.onerror = () => reject(new Error('Upload failed.'));
        xhr.send(form);
      });
      await clearDraft(); setDraftRestored(false);

      setPhase('checkout');
      const coRes = await fetch(`/api/orders/${order.id}/checkout`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(await authHeaders(session)) }, body: '{}' });
      const { url, error: coError } = await coRes.json();
      if (!coRes.ok || !url) throw new Error(coError || 'Could not start checkout.');
      window.location.href = url;
    } catch (err) {
      setError(err.message);
      setPhase('');
    }
  }

  if (window.location.pathname === '/privacy' || window.location.pathname === '/terms') return <LegalPage kind={window.location.pathname.slice(1)} />;
  if (window.location.pathname === '/login') return <AuthPage />;
  if (window.location.pathname === '/admin') return <AdminPage />;
  if (window.location.pathname === '/my') return <MyCreationsPage />;
  if (window.location.pathname === '/support') return <SupportPage />;
  if (orderId) return <OrderStatus orderId={orderId} onReset={() => { setOrderId(null); window.history.replaceState({}, '', '/'); }} />;
  if (window.location.pathname !== '/') return <NotFoundPage />;

  return (
    <div>
      <SiteNav user={user} supabase={supabase} landing />


      <section className="hero">
        <div className="hero-grid" aria-hidden="true">
          {Array.from({ length: 40 }, (_, i) => <PortraitTile key={i} i={i} />)}
        </div>
        <div className="hero-card">
          <p className="eyebrow">8 AI headshots · $20 · No studio</p>
          <h1>Professional headshots without a studio.</h1>
          <p className="hero-sub">The AI headshot generator for people who'd rather be working.</p>
          <p>Upload a few selfies from home and get <strong>8 studio-quality headshots</strong> for LinkedIn, your company page, or your next big role.</p>
          <ul className="hero-checks">
            <li>✓ Ready in about 30 minutes</li>
            <li>✓ 8 headshots for $20 — no subscription</li>
            <li>✓ Multiple styles &amp; backgrounds</li>
          </ul>
          <div className="hero-ctas">
            <a className="btn btn-primary btn-lg" href="#start">Start now</a>
            <a className="btn btn-ghost btn-lg" href="#pricing">See pricing</a>
          </div>
        </div>
      </section>

      <section id="how" className="section">
        <h2>How it works</h2>
        <div className="steps">
          <div className="step"><span>1</span><h3>Upload 3–12 selfies</h3><p>Clear, recent photos of just you. Different angles and expressions help.</p></div>
          <div className="step"><span>2</span><h3>Pick your look</h3><p>Choose a style, background, and outfit — corporate to creative.</p></div>
          <div className="step"><span>3</span><h3>Pay $20 once</h3><p>Secure checkout with Stripe. No subscription, no surprise renewals.</p></div>
          <div className="step"><span>4</span><h3>Close the tab, come back later</h3><p>After checkout you can close your browser — generation takes 15–30 minutes on our servers. Your 8 headshots appear in My creations, and we'll email you when they're ready.</p></div>
        </div>
      </section>

      <section id="styles" className="section section-alt">
        <h2>Styles for everyone</h2>
        <p className="muted">Tap a style to select it. Portraits below are AI examples of fictional people — your headshots are generated from your own selfies.</p>
        <div className="style-cards">
          {STYLES.map((s) => (
            <button key={s.id} type="button" aria-pressed={style === s.id} className={`style-card ${style === s.id ? 'selected' : ''}`} onClick={() => setStyle(s.id)}>
              <span className="style-photo">
                <img src={s.img} alt={s.alt} width="480" height="600" loading="lazy" />
                <span className="style-badge">AI example</span>
                {style === s.id && <span className="style-selected">Selected ✓</span>}
              </span>
              <strong>{s.label}</strong>
              <small>{s.desc}</small>
            </button>
          ))}
        </div>
      </section>

      <section id="start" className="section">
        <h2>Create your headshots</h2>
        <div className="builder">
          <div
            className={`dropzone ${busy ? 'dropzone-busy' : ''}`}
            aria-disabled={busy}
            onClick={() => { if (!busy) fileInput.current?.click(); }}
            onDragOver={(e) => e.preventDefault()}
            onDrop={(e) => { e.preventDefault(); if (!busy) setFiles((p) => [...p, ...[...e.dataTransfer.files].filter((f) => f.type.startsWith('image/'))].slice(0, 12)); }}
          >
            <input ref={fileInput} type="file" accept="image/*" multiple hidden disabled={busy} onChange={onPick} />
            <p className="drop-title">Drop your selfies here, or click to browse</p>
            <p>3–12 photos · JPG, PNG or WebP · just you, face visible, good light</p>
            <p className={files.length >= 3 ? 'ok' : 'muted'}>{files.length} / 12 uploaded{files.length >= 3 ? ' — ready ✓' : ` — add ${3 - files.length} more`}</p>
          </div>
          {previews.length > 0 && (
            <div className="previews">
              {previews.map((src, i) => (
                <div key={i} className="preview">
                  <img src={src} alt={`Selfie ${i + 1}`} />
                  <button aria-label="Remove photo" disabled={busy} onClick={() => setFiles(files.filter((_, j) => j !== i))}>×</button>
                </div>
              ))}
            </div>
          )}

          <fieldset className="mode-fieldset">
            <legend>How should we generate?</legend>
            <div className="mode-cards" role="radiogroup" aria-label="Generation mode">
              {GENERATION_MODES.map((m) => (
                <button key={m.id} type="button" role="radio" aria-checked={generationMode === m.id}
                  className={`mode-card ${generationMode === m.id ? 'selected' : ''}`}
                  disabled={busy} onClick={() => setGenerationMode(m.id)}>
                  <span className="mode-badge">{m.badge}</span>
                  <strong>{m.label}{generationMode === m.id ? ' ✓' : ''}</strong>
                  <small>{m.desc}</small>
                </button>
              ))}
            </div>
          </fieldset>

          <div className="options-grid">
            <label>Style
              <select value={style} disabled={busy} onChange={(e) => setStyle(e.target.value)}>
                {STYLES.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}
              </select>
            </label>
            <label>Background
              <select value={background} disabled={busy} onChange={(e) => setBackground(e.target.value)}>
                {BACKGROUNDS.map((b) => <option key={b}>{b}</option>)}
              </select>
            </label>
            <label>Outfit
              <select value={outfit} disabled={busy} onChange={(e) => setOutfit(e.target.value)}>
                {OUTFITS.map((o) => <option key={o}>{o}</option>)}
              </select>
            </label>
            <label>I present as *
              <select required value={presentation} disabled={busy} onChange={(e) => setPresentation(e.target.value)} aria-label="Presentation">
                <option value="">Select…</option>
                <option value="man">Man</option>
                <option value="woman">Woman</option>
                <option value="non-binary">Non-binary</option>
              </select>
            </label>
          </div>

          {draftRestored && files.length > 0 && <p className="notice-note" role="status">✓ Your {files.length} {files.length === 1 ? 'photo is' : 'photos are'} restored — no need to upload again.</p>}
          {!user && <p className="notice-note">Log in to create your headshots — your creations are saved to your account.{files.length > 0 ? ' Your selected photos are saved on this device and will be here after login — no re-upload.' : ''} <a className="link" href="/login?next=/#start" onClick={() => saveDraft({ files, style, background, outfit, presentation, generationMode })}>Log in</a> · <a className="link" href="/login?mode=signup&next=/#start" onClick={() => saveDraft({ files, style, background, outfit, presentation, generationMode })}>Create account</a></p>}
          {error && <p className="error">{error}</p>}
          <button className="btn btn-primary btn-lg btn-block" disabled={busy} aria-busy={busy} onClick={startCheckout}>
            {busy && <span className="btn-spinner" aria-hidden="true" />}
            <span role="status">{phase === 'creating' ? 'Creating order…' : phase === 'uploading' ? `Uploading ${files.length} selfies…` : phase === 'checkout' ? 'Starting checkout…' : user ? 'Continue to checkout — $20' : 'Log in to continue'}</span>
          </button>
          {busy && <Loading compact label={phase === 'creating' ? 'Creating your order…' : phase === 'uploading' ? `Uploading ${files.length} selfies…` : 'Starting checkout…'}
            progress={phase === 'creating' ? 12 : phase === 'uploading' ? 15 + uploadPct * 0.7 : 92} />}
          {busy && <div className="green-banner" role="alert">⚠️ <strong>Don't close this tab while uploading!</strong><span>Hang tight — once checkout finishes, you can close it.</span></div>}
          <p className="muted center">Your photos are stored privately and only used to generate your headshots.</p>
        </div>
      </section>

      <section id="pricing" className="section section-alt">
        <h2>Simple pricing</h2>
        <div className="price-card">
          <p className="price">$20<span> one-time</span></p>
          <ul>
            <li>✓ Pack of 8 professional AI headshots</li>
            <li>✓ Your chosen style, background &amp; outfit</li>
            <li>✓ High-resolution downloads</li>
            <li>✓ No subscription, ever</li>
          </ul>
          <a className="btn btn-primary btn-lg btn-block" href="#start">Get my headshots</a>
        </div>
      </section>

      <section id="faq" className="section">
        <h2>FAQ</h2>
        <details><summary>What photos should I upload?</summary><p>3–12 clear, recent selfies of only you, with your face fully visible in good light. Avoid sunglasses, hats, heavy filters, and group photos.</p></details>
        <details><summary>How long does it take? Can I close the tab?</summary><p>Don't close the tab while your selfies are uploading. After checkout, yes — close it. Generation runs on our servers and usually takes 15–30 minutes; your headshots will appear in My creations and we'll email you when they're ready.</p></details>
        <details><summary>Is it really just $20?</summary><p>Yes — 8 headshots, one $20 payment, no subscription or auto-renewal.</p></details>
        <details><summary>What happens to my photos?</summary><p>Uploads are stored in a private bucket and used only to generate your headshots. Results are delivered through private, expiring download links.</p></details>
      </section>

      <footer className="footer">
        <Logo />
        <p>© {new Date().getFullYear()} HeadshotProMax.com — Professional headshots, minus the studio.</p>
        <p><a href="/">Home</a> · <a href="/#start">Create headshots</a> · <a href="/my">My creations</a> · <a href="/support">Support</a> · <a href="/privacy">Privacy</a> · <a href="/terms">Terms</a> · <a href="/admin">Admin</a></p>
        <p className="muted">AI-generated images may not be a perfect likeness. Keep your order link private — it is your access key to your gallery.</p>
      </footer>
    </div>
  );
}

const STATUS_COPY = {
  created: 'Order created — waiting for your photos.',
  uploaded: 'Photos received — waiting for checkout.',
  checkout_started: 'Checkout started — complete payment to begin.',
  paid: 'Payment confirmed — your headshots are next in line. You can close this tab now — results will appear in My creations and we\'ll email you when they\'re ready.',
  queued_for_generation: 'Payment confirmed — your order is queued. You can close this tab now — it takes 15–30 minutes, and results will appear in My creations / by email.',
  generating: 'Generating your headshots on our servers… this usually takes 15–30 minutes. ✅ You can close this tab now — results will appear in My creations and we\'ll email you when they\'re ready.',
  ready: 'Your headshots are ready!',
  failed: 'Something went wrong during generation — file a support ticket below and we will make it right.',
};

function OrderStatus({ orderId, onReset }) {
  const { user, supabase } = useAuth();
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [imgsLoaded, setImgsLoaded] = useState(0);

  useEffect(() => {
    let stop = false;
    async function poll() {
      try {
        const res = await fetch(`/api/orders/${orderId}`);
        const json = await res.json();
        if (!res.ok) throw new Error(json.error || 'Order not found.');
        if (!stop) setData(json);
        if (!stop && !['ready', 'failed'].includes(json.order.status)) setTimeout(poll, 5000);
      } catch (err) {
        if (!stop) setError(err.message);
      }
    }
    poll();
    return () => { stop = true; };
  }, [orderId]);

  const status = data?.order?.status;
  return (
    <div className="status-page">
      <SiteNav user={user} supabase={supabase} />
      <main className="status-card">
        <h1>{status === 'ready' ? '🎉 Your headshots are ready' : 'Your headshots are on the way'}</h1>
        <div className="status-actions">
          <a className="btn btn-primary btn-lg" href="/">← Back to home</a>
          <a className="btn btn-ghost btn-lg" href="/my">My creations</a>
        </div>
        {error && <p className="error">{error}</p>}
        {!data && !error && <Loading label="Loading your order…" />}
        {data && (
          <>
            <p className="status-line">{STATUS_COPY[status] || status}</p>
            <p className="muted">Order for {data.order.email} · {data.order.style} · {data.order.background} · {data.order.outfit}{data.order.presentation ? ` · ${data.order.presentation}` : ''}{data.order.generation_mode ? ` · ${data.order.generation_mode === 'face_tower' ? 'Face + Head tower' : 'LoRA training'}` : ''}</p>
            {['generating', 'paid', 'queued_for_generation'].includes(status) && <><Loading label="Generating your headshots…" /><div className="green-banner" role="status">✓ <strong>You can close this browser now</strong><span>Generation runs on our servers — results in <a className="link" href="/my">My creations</a> in 15–30 minutes. We'll also email you.</span></div></>}
            {status === 'failed' && <div className="status-actions"><button className="btn btn-primary btn-lg" onClick={async()=>{await fetch(`/api/orders/${orderId}/retry`,{method:'POST'});window.location.reload();}}>Retry generation</button><a className="btn btn-ghost btn-lg" href={`/support?order=${orderId}`}>File a support ticket</a></div>}
            {data.results?.length > 0 && imgsLoaded < data.results.length && (
              <Loading compact label="Loading your headshots…" progress={(imgsLoaded / data.results.length) * 100} />
            )}
            {data.results?.length > 0 && (
              <div className="gallery">
                {data.results.map((r, i) => (
                  <figure key={r.path}>
                    <img src={r.url} alt={`Generated headshot ${i + 1}`} onLoad={() => setImgsLoaded((n) => n + 1)} onError={() => setImgsLoaded((n) => n + 1)} />
                    <a className="btn btn-primary" href={r.url} download={`headshot-${i + 1}.png`}>Download</a>
                  </figure>
                ))}
              </div>
            )}
            <div className="status-actions">
              <a className="btn btn-primary btn-lg" href="/">← Back to home</a>
              <button className="btn btn-ghost btn-lg" onClick={onReset}>Create more headshots</button>
            </div>
          </>
        )}
      </main>
    </div>
  );
}

function LegalPage({ kind }) {
  const privacy = kind === 'privacy';
  const { user, supabase } = useAuth();
  return (
    <div className="status-page"><SiteNav user={user} supabase={supabase} />
    <main className="status-card">
      <h1>{privacy ? 'Privacy Policy' : 'Terms of Service'}</h1>
      {privacy ? <>
        <p>We collect your email and the selfies you upload only to create and deliver your headshots. Photos are stored in a private bucket, sent to our AI generation provider (Cloudflare Workers AI) to produce your pack, and results are delivered through private, expiring links. Payment is processed by Stripe; we never see your card number.</p>
        <p>We do not sell your photos or use them to train models. To request deletion of your photos and results, contact <a className="link" href="/support">support</a> with your order link. Keep that link private — anyone with it can view your gallery.</p>
      </> : <>
        <p>HeadshotProMax provides a pack of 8 AI-generated headshots for a one-time $20 payment. No subscription. AI results vary and may not be a perfect likeness; if generation fails entirely, contact <a className="link" href="/support">support</a> for a retry or refund.</p>
        <p>Only upload photos of yourself, or photos you have permission to use. You receive a license to use your generated headshots for personal and professional purposes.</p>
      </>}
    </main></div>
  );
}

function AuthPage() {
  const params = new URLSearchParams(window.location.search);
  const [mode, setMode] = useState(params.get('mode') === 'signup' ? 'signup' : 'login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const { user, authLoading, authError, supabase } = useAuth();

  async function submit(e) {
    e.preventDefault(); setError(''); setNotice(''); setBusy(true);
    if (!supabase) { setError('Login unavailable, try again.'); setBusy(false); return; }
    try {
      if (mode === 'signup') {
        const { data, error } = await supabase.auth.signUp({ email, password });
        if (error) throw error;
        if (!data.session) setNotice('Account created. Check your email to confirm your address, then log in.');
        else window.location.href = params.get('next') || '/';
      } else {
        const { error } = await supabase.auth.signInWithPassword({ email, password });
        if (error) throw error;
        window.location.href = params.get('next') || '/';
      }
    } catch (err) { setError(err.message); }
    setBusy(false);
  }

  return (
    <div className="status-page">
      <SiteNav user={user} supabase={supabase} />
      <main className="status-card auth-card">
        <h1>{mode === 'signup' ? 'Create your account' : 'Welcome back'}</h1>
        {(params.get('next') || '').includes('#start') && <p className="notice-note">Your selected photos are saved on this device — after login you'll return to them, no re-upload.</p>}
        {authLoading && <Loading compact label="Loading…" />}
        {!authLoading && authError && !user && <p className="notice-note">Login unavailable, try again.</p>}
        {user && <p className="status-line">Logged in as {user.email}</p>}
        {!authLoading && !authError && !user && (
          <form className="auth-form" onSubmit={submit}>
            <label>Email<input type="email" required autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} /></label>
            <label>Password<input type="password" required minLength={6} autoComplete={mode === 'signup' ? 'new-password' : 'current-password'} value={password} onChange={(e) => setPassword(e.target.value)} /></label>
          {error && <p className="error">{error}</p>}
            {notice && <p className="notice-note">{notice}</p>}
            <button className="btn btn-primary btn-lg btn-block" disabled={busy} aria-busy={busy}>{busy && <span className="btn-spinner" aria-hidden="true" />}{busy ? 'Working…' : mode === 'signup' ? 'Sign up' : 'Log in'}</button>
            {busy && <Loading compact label={mode === 'signup' ? 'Creating your account…' : 'Logging you in…'} />}
          </form>
        )}
        {user && <div className="status-actions"><a className="btn btn-primary btn-lg" href="/my">My creations</a><a className="btn btn-ghost btn-lg" href="/">← Back to home</a></div>}
        <p className="muted">
          {mode === 'signup'
            ? <>Already have an account? <a className="link" href={`/login${params.get('next') ? `?next=${encodeURIComponent(params.get('next'))}` : ''}`}>Log in</a></>
            : <>New here? <a className="link" href={`/login?mode=signup${params.get('next') ? `&next=${encodeURIComponent(params.get('next'))}` : ''}`}>Create an account</a></>}
        </p>
      </main>
    </div>
  );
}


function MyCreationsPage() {
  const { session, user, authLoading, authError, supabase } = useAuth();
  const [orders, setOrders] = useState(null);
  const [error, setError] = useState('');
  useEffect(() => {
    if (!session) return;
    (async () => {
      try {
        const res = await fetch('/api/my/orders', { headers: await authHeaders(session) });
        const json = await res.json();
        if (!res.ok) throw new Error(json.error || 'Could not load your creations.');
        setOrders(json.orders);
      } catch (err) { setError(err.message); }
    })();
  }, [session?.access_token]);
  return (
    <div className="status-page">
      <SiteNav user={user} supabase={supabase} current="my" />
      <main className="admin-card">
        <h1>My creations</h1>
        <div className="status-actions" style={{ justifyContent: 'flex-start' }}>
          <a className="btn btn-ghost" href="/">← Back to home</a>
          <a className="btn btn-primary" href="/#start">Create new headshots</a>
        </div>
        <p className="muted">Orders keep generating on our servers even if you close your browser — check back here in 15–30 minutes, or wait for our email.</p>
        {authLoading && <Loading compact label="Loading…" />}
        {!authLoading && authError && !user && <p className="notice-note">Login unavailable, try again.</p>}
        {!authLoading && !authError && !user && (
          <><p>Log in to see your creations.</p>
          <a className="btn btn-primary btn-lg" href="/login?next=/my">Log in</a></>
        )}
        {user && error && <p className="error">{error}</p>}
        {user && !error && orders === null && (
          <div className="creations-loading">
            <Loading label="Loading your creations…" />
            {[0, 1, 2].map((i) => (
              <div key={i} className="creation-card creation-skeleton" aria-hidden="true">
                <div className="skeleton-thumb" />
                <div className="skeleton-lines"><span /><span /><span /></div>
              </div>
            ))}
          </div>
        )}
        {user && orders?.length === 0 && (
          <><p>No creations yet.</p><a className="btn btn-primary btn-lg" href="/#start">Create my headshots</a></>
        )}
        {orders?.map((o) => {
          const ready = o.status === 'ready' || o.results?.length > 0;
          const failed = o.status === 'failed';
          const label = ready ? 'Ready' : failed ? 'Failed'
            : o.status === 'generating' ? 'Generating…'
            : ['paid', 'queued_for_generation'].includes(o.status) ? 'Queued' : o.status;
          const href = `/?order=${o.id}`;
          return (
          <article key={o.id} className="creation-card creation-row">
            <a className="creation-thumb" href={href} aria-label={`Open ${o.style} creation`}>
              {o.results?.[0]
                ? <img src={o.results[0].url} alt="" loading="lazy" />
                : <span className="creation-thumb-placeholder" aria-hidden="true">{failed ? '!' : '◌'}</span>}
            </a>
            <div className="creation-main">
              <div className="creation-head">
                <h2>{o.style} headshots</h2>
                <span className={`badge badge-${o.status}`}>{label}</span>
              </div>
              <p className="creation-meta">
                {new Date(o.created_at).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })}
                {' · '}{o.background} · {o.outfit}
                {ready && o.results?.length ? ` · ${o.results.length} photos` : ''}
              </p>
              <p className="muted creation-note">
                {ready ? 'Your headshots are ready to view and download.'
                  : failed ? 'Something went wrong with this creation.'
                  : 'Still generating — tap View status to follow along.'}
              </p>
            </div>
            <div className="creation-actions">
              <a className="btn btn-primary btn-lg" href={href}>
                {ready ? 'View headshots' : failed ? 'View details' : 'View status'}
              </a>
              {failed && <a className="btn btn-ghost" href={`/support?order=${o.id}`}>Get help</a>}
            </div>
          </article>
          );
        })}
      </main>
    </div>
  );
}

function AdminPage() {
  const { session, user, authLoading, authError, supabase } = useAuth();
  const [tickets, setTickets] = useState(null);
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [imgsLoaded, setImgsLoaded] = useState(0);
  const [loading, setLoading] = useState(false);

  async function load() {
    if (!session) return;
    setLoading(true); setError('');
    try {
      const tres = await fetch('/api/admin/tickets', { headers: await authHeaders(session) });
      const tjson = await tres.json();
      if (tres.ok) setTickets(tjson.tickets);
      const res = await fetch('/api/admin/logs', { headers: await authHeaders(session) });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Could not load logs.');
      setData(json);
    } catch (err) { setError(err.message); }
    setLoading(false);
  }
  useEffect(() => { if (session) load(); }, [session?.access_token]);

  const fmt = (t) => t ? new Date(t).toLocaleString() : '—';
  return (
    <div className="status-page">
      <SiteNav user={user} supabase={supabase} />
      <main className="admin-card">
        <h1>Admin — creation logs</h1>
        {authLoading && <Loading compact label="Loading…" />}
        {!authLoading && authError && !user && <p className="notice-note">Login unavailable, try again.</p>}
        {!authLoading && !authError && !user && (
          <><p>Log in with the admin account to see creation logs.</p>
          <a className="btn btn-primary btn-lg" href="/login?next=/admin">Log in</a></>
        )}
        {user && error && <p className="error">{error}</p>}
        {user && !error && (
          <>
            <p><button className="btn btn-primary" disabled={loading} onClick={load}>{loading ? 'Refreshing…' : 'Refresh logs'}</button></p>
            {loading && <Loading compact label={data ? 'Refreshing logs…' : 'Loading logs & tickets…'} />}
            {data && <>
              <h2 className="admin-h2">Support tickets ({tickets?.length ?? '…'})</h2>
              {tickets?.length === 0 && <p className="muted">No support tickets yet.</p>}
              {tickets?.map((t) => (
                <section key={t.id} className="creation-card ticket-card">
                  <p><span className={`badge ${t.status === 'open' ? 'badge-generating' : 'badge-ready'}`}>{t.status}</span>{' '}
                    <strong>{t.subject}</strong><br />
                    <span className="muted">{t.email} · {new Date(t.created_at).toLocaleString()}{t.order_id ? <> · order <a className="link" href={`/?order=${t.order_id}`}>{String(t.order_id).slice(0, 8)}…</a></> : ''}</span></p>
                  <p className="ticket-message">{t.message}</p>
                  <button className="btn btn-ghost" onClick={async () => {
                    const next = t.status === 'open' ? 'closed' : 'open';
                    const r = await fetch(`/api/admin/tickets/${t.id}`, { method: 'PATCH',
                      headers: { 'Content-Type': 'application/json', ...(await authHeaders(session)) },
                      body: JSON.stringify({ status: next }) });
                    if (r.ok) setTickets((prev) => prev.map((x) => x.id === t.id ? { ...x, status: next } : x));
                  }}>{t.status === 'open' ? 'Close ticket' : 'Reopen ticket'}</button>
                </section>
              ))}
              <h2 className="admin-h2">Orders ({data.orders.length})</h2>
              <div className="table-wrap"><table className="logs-table">
                <thead><tr><th>Created</th><th>Email</th><th>Status</th><th>Look</th><th>Paid</th><th>Photos</th><th>Results</th><th>Error</th></tr></thead>
                <tbody>
                  {data.orders.map((o) => (
                    <tr key={o.id}>
                      <td>{fmt(o.created_at)}</td><td>{o.email}</td>
                      <td><span className={`badge badge-${o.status}`}>{o.status}</span></td>
                      <td>{o.style} / {o.background} / {o.outfit}{o.presentation ? ` / ${o.presentation}` : ''}{o.generation_mode ? ` / ${o.generation_mode}` : ''}</td>
                      <td>{o.admin ? 'admin $0' : o.paid ? `$${(o.amount_cents/100).toFixed(2)}` : '—'}</td>
                      <td>{o.uploads}</td><td>{o.results}</td><td className="cell-error">{o.error || ''}</td>
                    </tr>
                  ))}
                  {!data.orders.length && <tr><td colSpan="8">No orders yet.</td></tr>}
                </tbody>
              </table></div>
              <h2 className="admin-h2">Generation events ({data.events.length})</h2>
              <div className="table-wrap"><table className="logs-table">
                <thead><tr><th>Time</th><th>Event</th><th>Order</th><th>Detail</th></tr></thead>
                <tbody>
                  {data.events.map((e, i) => (
                    <tr key={e.id || i}><td>{fmt(e.created_at)}</td>
                      <td><span className="badge">{e.event}</span></td>
                      <td className="mono">{e.order_id ? e.order_id.slice(0, 8) : '—'}</td>
                      <td>{e.detail || ''}</td></tr>
                  ))}
                  {!data.events.length && <tr><td colSpan="4">No events yet. If this stays empty, re-run supabase/schema.sql in Supabase to create generation_logs.</td></tr>}
                </tbody>
              </table></div>
            </>}
          </>
        )}
      </main>
    </div>
  );
}

function SupportPage() {
  const { session, user, supabase } = useAuth();
  const params = new URLSearchParams(window.location.search);
  const [email, setEmail] = useState('');
  const [subject, setSubject] = useState('');
  const [message, setMessage] = useState('');
  const [orderId, setOrderId] = useState(params.get('order') || '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [sent, setSent] = useState(null);
  const [mine, setMine] = useState(null);
  useEffect(() => { if (user?.email) setEmail(user.email); }, [user?.email]);
  useEffect(() => {
    if (!session) return;
    (async () => {
      try {
        const res = await fetch('/api/support/tickets', { headers: await authHeaders(session) });
        const json = await res.json();
        if (res.ok) setMine(json.tickets);
      } catch { /* list is optional */ }
    })();
  }, [session?.access_token, sent]);
  async function submit(e) {
    e.preventDefault(); setError(''); setBusy(true);
    try {
      const res = await fetch('/api/support/tickets', { method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(await authHeaders(session)) },
        body: JSON.stringify({ email, subject, message, order_id: orderId || undefined }) });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Could not send your ticket.');
      setSent(json.ticket); setSubject(''); setMessage('');
    } catch (err) { setError(err.message); }
    setBusy(false);
  }
  return (
    <div className="status-page">
      <SiteNav user={user} supabase={supabase} current="support" />
      <main className="status-card auth-card support-card">
        <h1>Contact support</h1>
        <p className="muted">Problem with your headshots, payment, or download? File a ticket and we'll reply to your email.</p>
        {sent ? (
          <>
            <div className="green-banner" role="status">✓ <strong>Ticket sent</strong>
              <span>Reference {sent.id.slice(0, 8)}… — we'll reply to {email}.</span></div>
            <div className="status-actions">
              <a className="btn btn-primary btn-lg" href="/">← Back to home</a>
              {user && <a className="btn btn-ghost btn-lg" href="/my">My creations</a>}
              <button className="btn btn-ghost btn-lg" onClick={() => setSent(null)}>Send another</button>
            </div>
          </>
        ) : (
          <form className="auth-form" onSubmit={submit}>
            <label>Email<input type="email" required autoComplete="email" value={email} disabled={!!user}
              onChange={(e) => setEmail(e.target.value)} placeholder="you@example.com" /></label>
            <label>Subject<input type="text" required maxLength={120} value={subject}
              onChange={(e) => setSubject(e.target.value)} placeholder="e.g. My headshots don't look like me" /></label>
            <label>Order ID <span className="muted">(optional)</span><input type="text" maxLength={64} value={orderId}
              onChange={(e) => setOrderId(e.target.value)} placeholder="From your order link, if you have one" /></label>
            <label>Message<textarea required rows={6} maxLength={4000} value={message}
              onChange={(e) => setMessage(e.target.value)} placeholder="What happened? What did you expect?" /></label>
            {error && <p className="error">{error}</p>}
            <button className="btn btn-primary btn-lg btn-block" disabled={busy} aria-busy={busy}>
              {busy && <span className="btn-spinner" aria-hidden="true" />}
              <span>{busy ? 'Sending…' : 'Send support ticket'}</span>
            </button>
            {busy && <Loading compact label="Sending your ticket…" />}
          </form>
        )}
        {user && mine === null && <Loading compact label="Loading your tickets…" />}
        {user && mine?.length > 0 && (
          <>
            <h2 className="admin-h2">Your tickets</h2>
            {mine.map((t) => (
              <section key={t.id} className="creation-card ticket-card">
                <p><span className={`badge ${t.status === 'open' ? 'badge-generating' : 'badge-ready'}`}>{t.status}</span>{' '}
                  <strong>{t.subject}</strong><br />
                  <span className="muted">{new Date(t.created_at).toLocaleString()}</span></p>
                <p className="ticket-message">{t.message}</p>
              </section>
            ))}
          </>
        )}
      </main>
    </div>
  );
}

function NotFoundPage() {
  const { user, supabase } = useAuth();
  return (
    <div className="status-page">
      <SiteNav user={user} supabase={supabase} />
      <main className="status-card">
        <h1>Page not found</h1>
        <p className="status-line">That link doesn't exist — but your headshots might.</p>
        <div className="status-actions">
          <a className="btn btn-primary btn-lg" href="/">← Back to home</a>
          {user
            ? <a className="btn btn-ghost btn-lg" href="/my">My creations</a>
            : <a className="btn btn-ghost btn-lg" href="/login">Log in</a>}
        </div>
      </main>
    </div>
  );
}
