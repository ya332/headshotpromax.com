import { useEffect, useMemo, useRef, useState } from 'react';
import { getSupabase } from './supabaseClient.js';
import { STYLE_IMAGES } from './styleImages.js';
import { saveDraft, loadDraft, clearDraft } from './draftStore.js';
import { LANGS, useI18n } from './i18n.js';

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
  { id: 'corporate', labelKey:'corporate', descKey:'corporateD', label: 'Corporate', desc: 'Classic, boardroom-ready', img: STYLE_IMAGES.corporate, alt: 'AI example of the Corporate style: fictional woman in a navy suit' },
  { id: 'creative', labelKey:'creative', descKey:'creativeD', label: 'Creative', desc: 'Relaxed, modern, expressive', img: STYLE_IMAGES.creative, alt: 'AI example of the Creative style: fictional man in a black turtleneck' },
  { id: 'linkedin', labelKey:'linkedin', descKey:'linkedinD', label: 'LinkedIn', desc: 'Clean profile-photo look', img: STYLE_IMAGES.linkedin, alt: 'AI example of the LinkedIn style: fictional woman in a smart blazer' },
  { id: 'executive', labelKey:'executive', descKey:'executiveD', label: 'Executive', desc: 'Premium, confident, formal', img: STYLE_IMAGES.executive, alt: 'AI example of the Executive style: fictional man in a charcoal suit' },
];
const GENERATION_MODES = [
  { id: 'lora', labelKey:'lora', badgeKey:'loraBadge', descKey:'loraD', label: 'LoRA training', badge: 'New poses', desc: 'Trains a mini model on your selfies (~15–25 min). New poses and outfits — identity is learned, so it can drift.' },
  { id: 'face_tower', labelKey:'faceTower', badgeKey:'faceBadge', descKey:'faceD', label: 'Face + Head tower', badge: 'Face preserved · prototype', desc: 'Keeps your face/head from a selfie and generates only clothes + background. Faster, face stays yours — pose and expression come from your selfie, blending may show.' },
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
  const { lang, t, setLang } = useI18n();
  const path = window.location.pathname;
  return (
    <header className="nav">
      <Logo />
      {landing && (
        <nav className="nav-links" aria-label="On this page">
          <a href="#how">{t('how')}</a>
          <a href="#styles">{t('styles')}</a>
          <a href="#pricing">{t('pricing')}</a>
          <a href="#faq">{t('faq')}</a>
        </nav>
      )}
      <nav className="nav-auth" aria-label="Main">
        <a className={`btn ${path === '/' && !landing ? 'btn-primary' : 'btn-ghost'}`} href="/" aria-current={landing ? 'page' : undefined}>{t('home')}</a>
        {user
          ? <a className={`btn ${current === 'my' ? 'btn-primary' : 'btn-ghost'}`} href="/my" aria-current={current === 'my' ? 'page' : undefined}>{t('my')}</a>
          : <a className="btn btn-ghost" href="/login">{t('login')}</a>}
        <a className={`btn ${current === 'support' ? 'btn-primary' : 'btn-ghost'}`} href="/support" aria-current={current === 'support' ? 'page' : undefined}>{t('support')}</a>
        <a className="btn btn-primary" href="/#start">{t('create')}</a>
        <select className="lang-select" aria-label={t('language')} title={t('language')} value={lang} onChange={(e) => setLang(e.target.value)}>
          {LANGS.map((l) => <option key={l.code} value={l.code}>{l.label} · {l.name}</option>)}
        </select>
        {user && supabase && (
          <button className="btn btn-ghost nav-logout" onClick={async () => { await supabase.auth.signOut(); window.location.href = '/'; }}>{t('logout')}</button>
        )}
      </nav>
    </header>
  );
}

export default function App() {
  const { t } = useI18n();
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
    if (files.length < 3) return setError(t('errMin'));
    if (!presentation) return setError(t('errPresent'));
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
          <p className="eyebrow">{t('eyebrow')}</p>
          <h1>{t('heroTitle')}</h1>
          <p className="hero-sub">{t('heroSub')}</p>
          <p>{t('heroBody')}</p>
          <ul className="hero-checks">
            <li>{t('check1')}</li>
            <li>{t('check2')}</li>
            <li>{t('check3')}</li>
          </ul>
          <div className="hero-ctas">
            <a className="btn btn-primary btn-lg" href="#start">{t('startNow')}</a>
            <a className="btn btn-ghost btn-lg" href="#pricing">{t('seePricing')}</a>
          </div>
        </div>
      </section>

      <section id="how" className="section">
        <h2>{t('how')}</h2>
        <div className="steps">
          <div className="step"><span>1</span><h3>{t('step1t')}</h3><p>{t('step1')}</p></div>
          <div className="step"><span>2</span><h3>{t('step2t')}</h3><p>{t('step2')}</p></div>
          <div className="step"><span>3</span><h3>{t('step3t')}</h3><p>{t('step3')}</p></div>
          <div className="step"><span>4</span><h3>{t('step4t')}</h3><p>{t('step4')}</p></div>
        </div>
      </section>

      <section id="styles" className="section section-alt">
        <h2>{t('stylesTitle')}</h2>
        <p className="muted">{t('stylesNote')}</p>
        <div className="style-cards">
          {STYLES.map((s) => (
            <button key={s.id} type="button" aria-pressed={style === s.id} className={`style-card ${style === s.id ? 'selected' : ''}`} onClick={() => setStyle(s.id)}>
              <span className="style-photo">
                <img src={s.img} alt={s.alt} width="480" height="600" loading="lazy" />
                <span className="style-badge">{t('aiExample')}</span>
                {style === s.id && <span className="style-selected">{t('selected')}</span>}
              </span>
              <strong>{s.id === 'linkedin' ? 'LinkedIn' : t(s.labelKey)}</strong>
              <small>{t(s.descKey)}</small>
            </button>
          ))}
        </div>
      </section>

      <section id="start" className="section">
        <h2>{t('createTitle')}</h2>
        <div className="builder">
          <div
            className={`dropzone ${busy ? 'dropzone-busy' : ''}`}
            aria-disabled={busy}
            onClick={() => { if (!busy) fileInput.current?.click(); }}
            onDragOver={(e) => e.preventDefault()}
            onDrop={(e) => { e.preventDefault(); if (!busy) setFiles((p) => [...p, ...[...e.dataTransfer.files].filter((f) => f.type.startsWith('image/'))].slice(0, 12)); }}
          >
            <input ref={fileInput} type="file" accept="image/*" multiple hidden disabled={busy} onChange={onPick} />
            <p className="drop-title">{t('dropTitle')}</p>
            <p>{t('dropNote')}</p>
            <p className={files.length >= 3 ? 'ok' : 'muted'}>{t('uploaded',{n:files.length})}{files.length >= 3 ? t('readyCheck') : t('addMore',{n:3-files.length})}</p>
          </div>
          {previews.length > 0 && (
            <div className="previews">
              {previews.map((src, i) => (
                <div key={i} className="preview">
                  <img src={src} alt={`Selfie ${i + 1}`} />
                  <button aria-label={t('removePhoto')} disabled={busy} onClick={() => setFiles(files.filter((_, j) => j !== i))}>×</button>
                </div>
              ))}
            </div>
          )}

          <fieldset className="mode-fieldset">
            <legend>{t('modeQ')}</legend>
            <div className="mode-cards" role="radiogroup" aria-label="Generation mode">
              {GENERATION_MODES.map((m) => (
                <button key={m.id} type="button" role="radio" aria-checked={generationMode === m.id}
                  className={`mode-card ${generationMode === m.id ? 'selected' : ''}`}
                  disabled={busy} onClick={() => setGenerationMode(m.id)}>
                  <span className="mode-badge">{t(m.badgeKey)}</span>
                  <strong>{t(m.labelKey)}{generationMode === m.id ? ' ✓' : ''}</strong>
                  <small>{t(m.descKey)}</small>
                </button>
              ))}
            </div>
          </fieldset>

          <div className="options-grid">
            <label>{t('style')}
              <select value={style} disabled={busy} onChange={(e) => setStyle(e.target.value)}>
                {STYLES.map((s) => <option key={s.id} value={s.id}>{s.id === 'linkedin' ? 'LinkedIn' : t(s.labelKey)}</option>)}
              </select>
            </label>
            <label>{t('background')}
              <select value={background} disabled={busy} onChange={(e) => setBackground(e.target.value)}>
                {BACKGROUNDS.map((b) => <option key={b}>{b}</option>)}
              </select>
            </label>
            <label>{t('outfit')}
              <select value={outfit} disabled={busy} onChange={(e) => setOutfit(e.target.value)}>
                {OUTFITS.map((o) => <option key={o}>{o}</option>)}
              </select>
            </label>
            <label>{t('presentAs')}
              <select required value={presentation} disabled={busy} onChange={(e) => setPresentation(e.target.value)} aria-label="Presentation">
                <option value="">{t('select')}</option>
                <option value="man">{t('man')}</option>
                <option value="woman">{t('woman')}</option>
                <option value="non-binary">{t('nonbinary')}</option>
              </select>
            </label>
          </div>

          {draftRestored && files.length > 0 && <p className="notice-note" role="status">{t('restored',{n:files.length})}</p>}
          {!user && <p className="notice-note">{t('loginNote')}{files.length > 0 ? t('loginNotePhotos') : ''} <a className="link" href="/login?next=/#start" onClick={() => saveDraft({ files, style, background, outfit, presentation, generationMode })}>{t('login')}</a> · <a className="link" href="/login?mode=signup&next=/#start" onClick={() => saveDraft({ files, style, background, outfit, presentation, generationMode })}>{t('createAccount')}</a></p>}
          {error && <p className="error">{error}</p>}
          <button className="btn btn-primary btn-lg btn-block" disabled={busy} aria-busy={busy} onClick={startCheckout}>
            {busy && <span className="btn-spinner" aria-hidden="true" />}
            <span role="status">{phase === 'creating' ? t('creating') : phase === 'uploading' ? t('uploading',{n:files.length}) : phase === 'checkout' ? t('checkout') : user ? t('continueCheckout') : t('loginContinue')}</span>
          </button>
          {busy && <Loading compact label={phase === 'creating' ? t('creatingOrder') : phase === 'uploading' ? t('uploading',{n:files.length}) : t('checkout')}
            progress={phase === 'creating' ? 12 : phase === 'uploading' ? 15 + uploadPct * 0.7 : 92} />}
          {busy && <div className="green-banner" role="alert"><strong>{t('dontClose')}</strong><span>{t('dontCloseNote')}</span></div>}
          <p className="muted center">{t('privacyNote')}</p>
        </div>
      </section>

      <section id="pricing" className="section section-alt">
        <h2>{t('pricingTitle')}</h2>
        <div className="price-card">
          <p className="price">$20<span>{t('oneTime')}</span></p>
          <ul>
            <li>{t('price1')}</li>
            <li>{t('price2')}</li>
            <li>{t('price3')}</li>
            <li>{t('price4')}</li>
          </ul>
          <a className="btn btn-primary btn-lg btn-block" href="#start">{t('getMine')}</a>
        </div>
      </section>

      <section id="faq" className="section">
        <h2>{t('faq')}</h2>
        <details><summary>{t('faq1q')}</summary><p>{t('faq1')}</p></details>
        <details><summary>{t('faq2q')}</summary><p>{t('faq2')}</p></details>
        <details><summary>{t('faq3q')}</summary><p>{t('faq3')}</p></details>
        <details><summary>{t('faq4q')}</summary><p>{t('faq4')}</p></details>
      </section>

      <footer className="footer">
        <Logo />
        <p>© {new Date().getFullYear()} HeadshotProMax.com — {t('footerTag')}</p>
        <p><a href="/">{t('home')}</a> · <a href="/#start">{t('createHeadshots')}</a> · <a href="/my">{t('my')}</a> · <a href="/support">{t('support')}</a> · <a href="/privacy">{t('privacy')}</a> · <a href="/terms">{t('terms')}</a> · <a href="/admin">{t('admin')}</a></p>
        <p className="muted">{t('footerNote')}</p>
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
  const { t } = useI18n();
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
        <h1>{status === 'ready' ? t('readyTitle') : t('onWayTitle')}</h1>
        <div className="status-actions">
          <a className="btn btn-primary btn-lg" href="/">{t('backHome')}</a>
          <a className="btn btn-ghost btn-lg" href="/my">{t('my')}</a>
        </div>
        {error && <p className="error">{error}</p>}
        {!data && !error && <Loading label={t('loadingOrder')} />}
        {data && (
          <>
            <p className="status-line">{{ready:t('statusReady'),failed:t('statusFailed'),generating:t('statusGenerating')}[status] || STATUS_COPY[status] || status}</p>
            <p className="muted">Order for {data.order.email} · {data.order.style} · {data.order.background} · {data.order.outfit}{data.order.presentation ? ` · ${data.order.presentation}` : ''}{data.order.generation_mode ? ` · ${data.order.generation_mode === 'face_tower' ? 'Face + Head tower' : 'LoRA training'}` : ''}</p>
            {['generating', 'paid', 'queued_for_generation'].includes(status) && <><Loading label={t('generating')} /><div className="green-banner" role="status"><strong>{t('closeBrowser')}</strong><span>{t('closeBrowserNote')}</span></div></>}
            {status === 'failed' && <div className="status-actions"><button className="btn btn-primary btn-lg" onClick={async()=>{await fetch(`/api/orders/${orderId}/retry`,{method:'POST'});window.location.reload();}}>{t('retry')}</button><a className="btn btn-ghost btn-lg" href={`/support?order=${orderId}`}>{t('fileTicket')}</a></div>}
            {data.results?.length > 0 && imgsLoaded < data.results.length && (
              <Loading compact label={t('loadingHeadshots')} progress={(imgsLoaded / data.results.length) * 100} />
            )}
            {data.results?.length > 0 && (
              <div className="gallery">
                {data.results.map((r, i) => (
                  <figure key={r.path}>
                    <img src={r.url} alt={`Generated headshot ${i + 1}`} onLoad={() => setImgsLoaded((n) => n + 1)} onError={() => setImgsLoaded((n) => n + 1)} />
                    <a className="btn btn-primary" href={r.url} download={`headshot-${i + 1}.png`}>{t('download')}</a>
                  </figure>
                ))}
              </div>
            )}
            <div className="status-actions">
              <a className="btn btn-primary btn-lg" href="/">{t('backHome')}</a>
              <button className="btn btn-ghost btn-lg" onClick={onReset}>{t('createMore')}</button>
            </div>
          </>
        )}
      </main>
    </div>
  );
}

function LegalPage({ kind }) {
  const { t } = useI18n();
  const privacy = kind === 'privacy';
  const { user, supabase } = useAuth();
  return (
    <div className="status-page"><SiteNav user={user} supabase={supabase} />
    <main className="status-card">
      <h1>{privacy ? t('privacyTitle') : t('termsTitle')}</h1>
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
  const { t } = useI18n();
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
        <h1>{mode === 'signup' ? t('createAccountTitle') : t('welcomeBack')}</h1>
        {(params.get('next') || '').includes('#start') && <p className="notice-note">{t('photosSavedNote')}</p>}
        {authLoading && <Loading compact label={t('loading')} />}
        {!authLoading && authError && !user && <p className="notice-note">{t('loginUnavailable')}</p>}
        {user && <p className="status-line">{t('loggedInAs',{email:user.email})}</p>}
        {!authLoading && !authError && !user && (
          <form className="auth-form" onSubmit={submit}>
            <label>{t('email')}<input type="email" required autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} /></label>
            <label>{t('password')}<input type="password" required minLength={6} autoComplete={mode === 'signup' ? 'new-password' : 'current-password'} value={password} onChange={(e) => setPassword(e.target.value)} /></label>
          {error && <p className="error">{error}</p>}
            {notice && <p className="notice-note">{notice}</p>}
            <button className="btn btn-primary btn-lg btn-block" disabled={busy} aria-busy={busy}>{busy && <span className="btn-spinner" aria-hidden="true" />}{busy ? t('working') : mode === 'signup' ? t('signup') : t('login')}</button>
            {busy && <Loading compact label={mode === 'signup' ? t('creatingAccount') : t('loggingIn')} />}
          </form>
        )}
        {user && <div className="status-actions"><a className="btn btn-primary btn-lg" href="/my">{t('my')}</a><a className="btn btn-ghost btn-lg" href="/">{t('backHome')}</a></div>}
        <p className="muted">
          {mode === 'signup'
            ? <>{t('alreadyAccount')} <a className="link" href={`/login${params.get('next') ? `?next=${encodeURIComponent(params.get('next'))}` : ''}`}>Log in</a></>
            : <>{t('newHere')} <a className="link" href={`/login?mode=signup${params.get('next') ? `&next=${encodeURIComponent(params.get('next'))}` : ''}`}>{t('createAccount')}</a></>}
        </p>
      </main>
    </div>
  );
}


function MyCreationsPage() {
  const { t } = useI18n();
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
        <h1>{t('my')}</h1>
        <div className="status-actions" style={{ justifyContent: 'flex-start' }}>
          <a className="btn btn-ghost" href="/">{t('backHome')}</a>
          <a className="btn btn-primary" href="/#start">{t('createNew')}</a>
        </div>
        <p className="muted">{t('myNote')}</p>
        {authLoading && <Loading compact label={t('loading')} />}
        {!authLoading && authError && !user && <p className="notice-note">{t('loginUnavailable')}</p>}
        {!authLoading && !authError && !user && (
          <><p>{t('loginToSee')}</p>
          <a className="btn btn-primary btn-lg" href="/login?next=/my">{t('login')}</a></>
        )}
        {user && error && <p className="error">{error}</p>}
        {user && !error && orders === null && (
          <div className="creations-loading">
            <Loading label={t('loadingCreations')} />
            {[0, 1, 2].map((i) => (
              <div key={i} className="creation-card creation-skeleton" aria-hidden="true">
                <div className="skeleton-thumb" />
                <div className="skeleton-lines"><span /><span /><span /></div>
              </div>
            ))}
          </div>
        )}
        {user && orders?.length === 0 && (
          <><p>{t('noCreations')}</p><a className="btn btn-primary btn-lg" href="/#start">{t('createMy')}</a></>
        )}
        {orders?.map((o) => {
          const ready = o.status === 'ready' || o.results?.length > 0;
          const failed = o.status === 'failed';
          const label = ready ? t('ready') : failed ? t('failed')
            : o.status === 'generating' ? t('generatingBadge')
            : ['paid', 'queued_for_generation'].includes(o.status) ? t('queued') : o.status;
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
                <h2>{o.style} {t('headshotsSuffix')}</h2>
                <span className={`badge badge-${o.status}`}>{label}</span>
              </div>
              <p className="creation-meta">
                {new Date(o.created_at).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })}
                {' · '}{o.background} · {o.outfit}
                {ready && o.results?.length ? ` · ${t('photosCount',{n:o.results.length})}` : ''}
              </p>
              <p className="muted creation-note">
                {ready ? t('readyNote') : failed ? t('failedNote') : t('generatingNote')}
              </p>
            </div>
            <div className="creation-actions">
              <a className="btn btn-primary btn-lg" href={href}>
                {ready ? t('viewHeadshots') : failed ? t('viewDetails') : t('viewStatus')}
              </a>
              {failed && <a className="btn btn-ghost" href={`/support?order=${o.id}`}>{t('getHelp')}</a>}
            </div>
          </article>
          );
        })}
      </main>
    </div>
  );
}

function AdminPage() {
  const { t } = useI18n();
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
        <h1>{t('adminTitle')}</h1>
        {authLoading && <Loading compact label={t('loading')} />}
        {!authLoading && authError && !user && <p className="notice-note">{t('loginUnavailable')}</p>}
        {!authLoading && !authError && !user && (
          <><p>{t('adminLogin')}</p>
          <a className="btn btn-primary btn-lg" href="/login?next=/admin">{t('login')}</a></>
        )}
        {user && error && <p className="error">{error}</p>}
        {user && !error && (
          <>
            <p><button className="btn btn-primary" disabled={loading} onClick={load}>{loading ? t('refreshing') : t('refresh')}</button></p>
            {loading && <Loading compact label={data ? t('refreshingLogs') : t('loadingLogs')} />}
            {data && <>
              <h2 className="admin-h2">{t('supportTickets')} ({tickets?.length ?? '…'})</h2>
              {tickets?.length === 0 && <p className="muted">{t('noTickets')}</p>}
              {tickets?.map((ticket) => (
                <section key={ticket.id} className="creation-card ticket-card">
                  <p><span className={`badge ${ticket.status === 'open' ? 'badge-generating' : 'badge-ready'}`}>{ticket.status}</span>{' '}
                    <strong>{ticket.subject}</strong><br />
                    <span className="muted">{ticket.email} · {new Date(ticket.created_at).toLocaleString()}{ticket.order_id ? <> · order <a className="link" href={`/?order=${ticket.order_id}`}>{String(ticket.order_id).slice(0, 8)}…</a></> : ''}</span></p>
                  <p className="ticket-message">{ticket.message}</p>
                  <button className="btn btn-ghost" onClick={async () => {
                    const next = ticket.status === 'open' ? 'closed' : 'open';
                    const r = await fetch(`/api/admin/tickets/${ticket.id}`, { method: 'PATCH',
                      headers: { 'Content-Type': 'application/json', ...(await authHeaders(session)) },
                      body: JSON.stringify({ status: next }) });
                    if (r.ok) setTickets((prev) => prev.map((x) => x.id === ticket.id ? { ...x, status: next } : x));
                  }}>{ticket.status === 'open' ? t('closeTicket') : t('reopenTicket')}</button>
                </section>
              ))}
              <h2 className="admin-h2">{t('orders')} ({data.orders.length})</h2>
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
                  {!data.orders.length && <tr><td colSpan="8">{t('noOrders')}</td></tr>}
                </tbody>
              </table></div>
              <h2 className="admin-h2">{t('events')} ({data.events.length})</h2>
              <div className="table-wrap"><table className="logs-table">
                <thead><tr><th>Time</th><th>Event</th><th>Order</th><th>Detail</th></tr></thead>
                <tbody>
                  {data.events.map((e, i) => (
                    <tr key={e.id || i}><td>{fmt(e.created_at)}</td>
                      <td><span className="badge">{e.event}</span></td>
                      <td className="mono">{e.order_id ? e.order_id.slice(0, 8) : '—'}</td>
                      <td>{e.detail || ''}</td></tr>
                  ))}
                  {!data.events.length && <tr><td colSpan="4">{t('noEvents')}</td></tr>}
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
  const { t } = useI18n();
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
        <h1>{t('contactSupport')}</h1>
        <p className="muted">{t('supportNote')}</p>
        {sent ? (
          <>
            <div className="green-banner" role="status"><strong>{t('ticketSent')}</strong><span>{t('ticketRef',{ref:sent.id.slice(0,8),email})}</span></div>
            <div className="status-actions">
              <a className="btn btn-primary btn-lg" href="/">{t('backHome')}</a>
              {user && <a className="btn btn-ghost btn-lg" href="/my">{t('my')}</a>}
              <button className="btn btn-ghost btn-lg" onClick={() => setSent(null)}>{t('sendAnother')}</button>
            </div>
          </>
        ) : (
          <form className="auth-form" onSubmit={submit}>
            <label>{t('email')}<input type="email" required autoComplete="email" value={email} disabled={!!user}
              onChange={(e) => setEmail(e.target.value)} placeholder="you@example.com" /></label>
            <label>{t('subject')}<input type="text" required maxLength={120} value={subject}
              onChange={(e) => setSubject(e.target.value)} placeholder={t('subjectPh')} /></label>
            <label>{t('orderId')} <span className="muted">{t('optional')}</span><input type="text" maxLength={64} value={orderId}
              onChange={(e) => setOrderId(e.target.value)} placeholder={t('orderIdPh')} /></label>
            <label>{t('message')}<textarea required rows={6} maxLength={4000} value={message}
              onChange={(e) => setMessage(e.target.value)} placeholder={t('messagePh')} /></label>
            {error && <p className="error">{error}</p>}
            <button className="btn btn-primary btn-lg btn-block" disabled={busy} aria-busy={busy}>
              {busy && <span className="btn-spinner" aria-hidden="true" />}
              <span>{busy ? t('sending') : t('sendTicket')}</span>
            </button>
            {busy && <Loading compact label={t('sendingTicket')} />}
          </form>
        )}
        {user && mine === null && <Loading compact label={t('loadingTickets')} />}
        {user && mine?.length > 0 && (
          <>
            <h2 className="admin-h2">{t('yourTickets')}</h2>
            {mine.map((ticket) => (
              <section key={ticket.id} className="creation-card ticket-card">
                <p><span className={`badge ${ticket.status === 'open' ? 'badge-generating' : 'badge-ready'}`}>{ticket.status}</span>{' '}
                  <strong>{ticket.subject}</strong><br />
                  <span className="muted">{new Date(ticket.created_at).toLocaleString()}</span></p>
                <p className="ticket-message">{ticket.message}</p>
              </section>
            ))}
          </>
        )}
      </main>
    </div>
  );
}

function NotFoundPage() {
  const { t } = useI18n();
  const { user, supabase } = useAuth();
  return (
    <div className="status-page">
      <SiteNav user={user} supabase={supabase} />
      <main className="status-card">
        <h1>{t('notFound')}</h1>
        <p className="status-line">{t('notFoundNote')}</p>
        <div className="status-actions">
          <a className="btn btn-primary btn-lg" href="/">{t('backHome')}</a>
          {user
            ? <a className="btn btn-ghost btn-lg" href="/my">{t('my')}</a>
            : <a className="btn btn-ghost btn-lg" href="/login">{t('login')}</a>}
        </div>
      </main>
    </div>
  );
}
