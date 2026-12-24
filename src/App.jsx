import { useEffect, useMemo, useRef, useState } from 'react';
import { getSupabase } from './supabaseClient.js';
import { getCachedImageUrl, resultCacheKey, invalidateLockedImages, clearResultImageCache, invalidateCachedImage } from './imageCache.js';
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
      {label ? <p className="app-loading-text">{label}{pct != null ? ` ${pct}%` : ''}</p> : null}
      <div className="loading-bar" role="progressbar" aria-label={label}
        aria-valuemin={pct != null ? 0 : undefined} aria-valuemax={pct != null ? 100 : undefined} aria-valuenow={pct ?? undefined}>
        <span className={pct != null ? 'loading-fill' : ''} style={pct != null ? { width: `${pct}%` } : undefined} />
      </div>
    </div>
  );
}

// Image served from the on-device cache (IndexedDB blob -> object URL)
// after the first fetch, so preview/details/My creations don't re-request
// the backend. cacheKey must be stable across visits (see imageCache.js).
function CachedImg({ cacheKey, src, headers, alt = '', onLoad, onError, ...rest }) {
  const [url, setUrl] = useState('');
  const headersKey = headers?.Authorization || '';
  useEffect(() => {
    let live = true;
    getCachedImageUrl(cacheKey, src, headers)
      .then((u) => { if (live) setUrl(u); })
      .catch(() => { if (live) { setUrl(src); onError?.(); } });
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cacheKey, src, headersKey]);
  if (!url) return <span className="cached-img-placeholder" aria-hidden="true" />;
  const handleError = () => {
    // Cached blob didn't render (e.g. poisoned non-image): evict + direct src once.
    if (url.startsWith('blob:')) { invalidateCachedImage(cacheKey); setUrl(src); }
    onError?.();
  };
  return <img src={url} alt={alt} onLoad={onLoad} onError={handleError} {...rest} />;
}

// Example portraits are AI-generated fictional people — not real customers.
const STYLES = [
  { id: 'corporate', labelKey:'corporate', descKey:'corporateD', label: 'Corporate', desc: 'Classic, boardroom-ready', img: '/assets/styles/corporate.jpg?v=2', alt: 'AI example of the Corporate style: fictional woman in a navy suit' },
  { id: 'creative', labelKey:'creative', descKey:'creativeD', label: 'Creative', desc: 'Relaxed, modern, expressive', img: '/assets/styles/creative.jpg?v=2', alt: 'AI example of the Creative style: fictional man in a black turtleneck' },
  { id: 'linkedin', labelKey:'linkedin', descKey:'linkedinD', label: 'LinkedIn', desc: 'Clean profile-photo look', img: '/assets/styles/linkedin.jpg?v=2', alt: 'AI example of the LinkedIn style: fictional woman in a smart blazer' },
  { id: 'executive', labelKey:'executive', descKey:'executiveD', label: 'Executive', desc: 'Premium, confident, formal', img: '/assets/styles/executive.jpg?v=2', alt: 'AI example of the Executive style: fictional man in a charcoal suit' },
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

// Readable local timestamp (viewer timezone, locale date order).
// EN: "Dec 24, 2026 · 2:21 PM" (12h). TR/ES/FR/DE: "24 Ara 2026 · 14:21" (24h/military).
function formatTimestamp(value, lang) {
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '';
  const date = new Intl.DateTimeFormat(lang, { month: 'short', day: 'numeric', year: 'numeric' }).format(d);
  const time = new Intl.DateTimeFormat(lang, {
    hour: lang === 'en' ? 'numeric' : '2-digit', minute: '2-digit',
    hourCycle: lang === 'en' ? 'h12' : 'h23',
  }).format(d);
  return `${date} · ${time}`;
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
          <button className="btn btn-ghost nav-logout" onClick={async () => { await clearResultImageCache(); await supabase.auth.signOut(); window.location.href = '/'; }}>{t('logout')}</button>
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
  const [legalAccepted, setLegalAccepted] = useState(false);
  const [guestEmail, setGuestEmail] = useState('');
  const [emailRegistered, setEmailRegistered] = useState(false);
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
        if (draft.guestEmail) setGuestEmail(draft.guestEmail);
        if (draft.legalAccepted) setLegalAccepted(true);
      }
      draftLoaded.current = true;
    });
  }, []);

  // Keep the draft current as they pick photos/look.
  useEffect(() => {
    if (!draftLoaded.current || busy) return;
    const t = setTimeout(() => {
      if (files.length) saveDraft({ files, style, background, outfit, presentation, generationMode, guestEmail, legalAccepted });
      else clearDraft();
    }, 300);
    return () => clearTimeout(t);
  }, [files, style, background, outfit, presentation, generationMode, guestEmail, legalAccepted, busy]);

  // Registered delivery email in guest checkout -> redirect to account
  // login (draft/selfies/style/email preserved in IndexedDB, restored
  // after login, order then goes through the logged-in route with that
  // account's rate limits). Server enforces the same rule with
  // code=email_registered, so bypassing this UI check gains nothing.
  async function redirectToLogin(email) {
    await saveDraft({ files, style, background, outfit, presentation, generationMode, guestEmail: email, legalAccepted });
    window.location.href = `/login?next=${encodeURIComponent('/#start')}&email=${encodeURIComponent(email)}&reason=registered`;
  }
  useEffect(() => {
    if (user || busy) return;
    const email = guestEmail.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { setEmailRegistered(false); return; }
    let live = true; let redirectTimer = null;
    const t = setTimeout(async () => {
      try {
        const res = await fetch('/api/guest/email-check', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...(await authHeaders(session)) },
          body: JSON.stringify({ email }),
        });
        const json = await res.json().catch(() => ({}));
        if (!live) return;
        setEmailRegistered(Boolean(json.registered));
        if (json.registered) {
          // Brief grace period to correct a typo; editing the email
          // cancels via effect cleanup.
          redirectTimer = setTimeout(() => { if (live) redirectToLogin(email); }, 2000);
        }
      } catch { if (live) setEmailRegistered(false); }
    }, 700);
    return () => { live = false; clearTimeout(t); if (redirectTimer) clearTimeout(redirectTimer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [guestEmail, user, busy]);

  function onPick(e) {
    const picked = [...e.target.files].filter((f) => f.type.startsWith('image/'));
    setError('');
    setFiles((prev) => [...prev, ...picked].slice(0, 12));
    e.target.value = '';
  }

  async function startCheckout() {
    if (busy) return;
    setError('');
    if (files.length < 6) return setError(t('errMin'));
    if (!presentation) return setError(t('errPresent'));
    if (!legalAccepted) return setError(t('errLegal'));
    if (!user && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(guestEmail.trim())) return setError(t('errEmail'));
    if (!user && emailRegistered) { redirectToLogin(guestEmail.trim().toLowerCase()); return; }
    setPhase('creating');
    try {
      let idemKey = sessionStorage.getItem('hpm-idem-key');
      if (!idemKey) { idemKey = crypto.randomUUID(); sessionStorage.setItem('hpm-idem-key', idemKey); }
      const orderRes = await fetch(user ? '/api/orders' : '/api/guest/orders', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': idemKey, ...(await authHeaders(session)) },
        body: JSON.stringify({ ...(user ? {} : { email: guestEmail.trim() }), style, background, outfit, presentation, generation_mode: generationMode, legal_accepted: true, legal_version: '2026-12-24', client_request_id: idemKey }),
      });
      const { order, token: guestToken, error: orderError, code: orderCode } = await orderRes.json();
      if (!orderRes.ok) {
        if (orderCode === 'email_registered') { setEmailRegistered(true); setPhase(''); redirectToLogin(guestEmail.trim().toLowerCase()); return; }
        throw new Error(orderError || 'Could not create order.');
      }

      setPhase('uploading'); setUploadPct(0);
      const form = new FormData();
      files.forEach((f) => form.append('selfies', f));
      await new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open('POST', `/api/orders/${order.id}/uploads`);
        if (session?.access_token) xhr.setRequestHeader('Authorization', `Bearer ${session.access_token}`);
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
      const coRes = await fetch(`/api/orders/${order.id}/checkout`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(await authHeaders(session)) }, body: JSON.stringify(guestToken ? { token: guestToken } : {}) });
      const { url, error: coError, code: coCode } = await coRes.json();
      if (!coRes.ok || !url) {
        if (coCode === 'email_registered') { setEmailRegistered(true); setPhase(''); redirectToLogin(guestEmail.trim().toLowerCase()); return; }
        throw new Error(coError || 'Could not start checkout.');
      }
      sessionStorage.removeItem('hpm-idem-key');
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
            <li>✓ {t('privacyNote')}</li>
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
                <CachedImg cacheKey={`style:v2:${s.id}`} src={s.img} alt={s.alt} width="480" height="600" loading="lazy" />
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
            <p className={files.length >= 6 ? 'ok' : 'muted'}>{t('uploaded',{n:files.length})}{files.length >= 6 ? t('readyCheck') : t('addMore',{n:6-files.length})}</p>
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
                  <strong>{t(m.labelKey)}</strong>
                  <small>{t(m.descKey)}</small>
                </button>
              ))}
            </div>
          </fieldset>

          <div className="options-grid">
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
          {!user && <div className="options-grid"><label>{t('guestEmail')}<input type="email" required autoComplete="email" value={guestEmail} disabled={busy} onChange={(e) => { setGuestEmail(e.target.value); setEmailRegistered(false); }} placeholder="you@example.com" /></label></div>}
          {!user && emailRegistered && (
            <p className="notice-note" role="alert">{t('registeredEmail')}{' '}
              <button type="button" className="btn btn-primary" onClick={() => redirectToLogin(guestEmail.trim().toLowerCase())}>{t('login')}</button>
            </p>
          )}
          {!user && !emailRegistered && <p className="notice-note">{t('guestNote')} <a className="link" href="/login?next=/#start" onClick={() => saveDraft({ files, style, background, outfit, presentation, generationMode, guestEmail, legalAccepted })}>{t('login')}</a></p>}
          <label className="legal-check">
            <input type="checkbox" checked={legalAccepted} disabled={busy} onChange={(e) => setLegalAccepted(e.target.checked)} />
            <span>{t('agreePre')}<a className="link" href="/terms" target="_blank" rel="noreferrer">{t('agreeTerms')}</a>{t('agreeMid')}<a className="link" href="/privacy" target="_blank" rel="noreferrer">{t('agreePrivacy')}</a>{t('agreePost')}</span>
          </label>
          {error && <p className="error">{error}</p>}
          <button className="btn btn-primary btn-lg btn-block" disabled={busy || (!user && emailRegistered)} aria-busy={busy} onClick={startCheckout}>
            {busy && <span className="btn-spinner" aria-hidden="true" />}
            <span role="status">{phase === 'creating' ? t('creating') : phase === 'uploading' ? t('uploading',{n:files.length}) : phase === 'checkout' ? t('checkout') : user ? t('continueCheckout') : t('guestGenerate')}</span>
          </button>
          {busy && <Loading compact label="" progress={phase === 'creating' ? 12 : phase === 'uploading' ? 15 + uploadPct * 0.7 : 92} />}
          {busy && <p className="muted center" role="alert">{t('dontClose')}</p>}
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
        <div className="compare-card">
          <h3>{t('cmpTitle')}</h3>
          <div className="compare-grid" role="table" aria-label={t('cmpTitle')}>
            <div className="compare-head" role="row"><span role="columnheader" /><span role="columnheader">{t('cmpStudio')}</span><span role="columnheader" className="compare-us">{t('cmpUs')}</span></div>
            {[['cmpCost','cmpStudioCost','cmpUsCost'],['cmpTime','cmpStudioTime','cmpUsTime'],['cmpPhotos','cmpStudioPhotos','cmpUsPhotos']].map(([a,b,c]) => (
              <div className="compare-row" role="row" key={a}><span role="rowheader">{t(a)}</span><span role="cell">{t(b)}</span><span role="cell" className="compare-us">{t(c)}</span></div>
            ))}
          </div>
          <p className="muted compare-note">{t('cmpNote')}</p>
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
        <p><a href="/">{t('home')}</a> · <a href="/#start">{t('createHeadshots')}</a> · <a href="/my">{t('my')}</a> · <a href="/support">{t('support')}</a> · <a href="/privacy">{t('privacy')}</a> · <a href="/terms">{t('terms')}</a> · <a href="/guides/linkedin-headshot/">Guides</a></p>
        <p className="muted">{t('footerNote')}</p>
      </footer>
    </div>
  );
}

function OrderIdChip({ id }) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  if (!id) return null;
  const short = String(id).slice(0, 8);
  async function copy() {
    try { await navigator.clipboard.writeText(String(id)); }
    catch {
      const ta = document.createElement('textarea');
      ta.value = String(id); document.body.appendChild(ta); ta.select();
      document.execCommand('copy'); ta.remove();
    }
    setCopied(true); setTimeout(() => setCopied(false), 2000);
  }
  return (
    <span className="order-id-chip">
      <span className="muted">{t('orderId')}</span>{' '}
      <code className="mono" title={String(id)}>#{short}</code>{' '}
      <button type="button" className="btn btn-ghost order-id-copy" onClick={copy} aria-label={`${t('copy')} ${t('orderId')} ${id}`}>
        {copied ? t('copied') : t('copy')}
      </button>
    </span>
  );
}

const SUPPORT_TOPICS = [
  { id: 'not_like_me', label: 'topicNotLikeMe', msg: 'msgNotLikeMe' },
  { id: 'generation_failed', label: 'topicFailed', msg: 'msgFailed' },
  { id: 'taking_too_long', label: 'topicTooLong', msg: 'msgTooLong' },
  { id: 'refund', label: 'topicRefund', msg: 'msgRefund' },
  { id: 'unlock_payment', label: 'topicUnlock', msg: 'msgUnlock' },
  { id: 'other', label: 'topicOther', msg: null },
];
function supportHref(orderId, topic) {
  const q = new URLSearchParams();
  if (orderId) q.set('order', orderId);
  if (topic) q.set('topic', topic);
  // Carry the guest token through so "Back to creation" can reopen the order.
  const cur = new URLSearchParams(window.location.search);
  if (orderId && cur.get('order') === orderId && cur.get('token')) q.set('token', cur.get('token'));
  const qs = q.toString();
  return `/support${qs ? `?${qs}` : ''}`;
}
function GetHelpButton({ orderId, topic, className = '' }) {
  const { t } = useI18n();
  return <a className={`btn btn-help btn-lg ${className}`} href={supportHref(orderId, topic)}>🛟 {t('getHelp')}</a>;
}

function GalleryItem({ orderId, index, result, session, guest, onSettled }) {
  const { t } = useI18n();
  const [downloadUrl, setDownloadUrl] = useState('');
  const cacheKey = resultCacheKey(orderId, index, result.locked);
  const headers = session?.access_token ? { Authorization: `Bearer ${session.access_token}` } : {};
  useEffect(() => {
    if (result.locked) return;
    let live = true;
    // Same cache entry as the preview img: no second backend request.
    getCachedImageUrl(cacheKey, result.url, headers)
      .then((u) => { if (live) setDownloadUrl(u); }).catch(() => {});
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cacheKey, result.url, session?.access_token]);
  return (
    <figure>
      <CachedImg cacheKey={cacheKey} src={result.url} headers={headers}
        alt={`Generated headshot ${index + 1}`} onLoad={onSettled} onError={onSettled} />
      {result.locked
        ? <span className="btn btn-ghost" aria-disabled="true">🔒 {t('locked')}</span>
        : <a className="btn btn-primary" href={downloadUrl || result.url} download={`headshot-${index + 1}.jpg`}>{index === 0 && guest ? t('freeDownload') : t('download')}</a>}
    </figure>
  );
}

function OrderStatus({ orderId, onReset }) {
  const { lang, t } = useI18n();
  const { session, user, supabase } = useAuth();
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [imgsLoaded, setImgsLoaded] = useState(0);
  const [refundMsg, setRefundMsg] = useState('');

  useEffect(() => {
    let stop = false;
    async function poll() {
      try {
        const token = new URLSearchParams(window.location.search).get('token') || '';
        const res = await fetch(`/api/orders/${orderId}${token ? `?token=${encodeURIComponent(token)}` : ''}`);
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
  // After unlock, blurred previews in the device cache must not be reused.
  const wasLocked = useRef(null);
  useEffect(() => {
    const locked = data?.order?.locked;
    if (locked === undefined) return;
    if (wasLocked.current === true && locked === false) invalidateLockedImages(orderId);
    wasLocked.current = locked;
  }, [data?.order?.locked, orderId]);
  const pending = ['created', 'checkout_started', 'paid', 'queued_for_generation', 'generating'].includes(status);
  const ageMin = data?.order?.created_at ? (Date.now() - Date.parse(data.order.created_at)) / 60000 : 0;
  const tooLong = pending && ageMin > 30;
  const title = status === 'ready' ? t('completed')
    : status === 'failed' ? t('failed') : t('generatingBadge');
  return (
    <div className="status-page">
      <SiteNav user={user} supabase={supabase} />
      <main className="status-card">
        <div className="order-back">
          <a className="btn btn-primary btn-lg" href="/my">{t('backToMyCreations')}</a>
        </div>
        {status === 'ready' ? <div className="green-banner" role="status">✓ {title}</div> : <h1>{title}</h1>}
        {error && <p className="error">{error}</p>}
        {!data && !error && <Loading label={t('loadingOrder')} />}
        {data && (
          <>
            <p><span className="badge badge-mode">{data.order.generation_mode === 'face_tower' ? t('faceTower') : t('lora')}</span>{' '}
              <OrderIdChip id={data.order.id || orderId} /></p>
            {data.order.created_at && (
              <p className="creation-date order-date">
                <time dateTime={data.order.created_at}>{formatTimestamp(data.order.created_at, lang)}</time>
              </p>
            )}
            {pending && <>
              <Loading label="" />
              <div className="green-banner green-banner-sm" role="status">{tooLong ? t('topicTooLong') : `${t('closeBrowser')} · 15–30 min`}</div>
            </>}
            {status === 'failed' && <>
              {refundMsg && <p className="notice-note" role="status">{refundMsg}</p>}
              <div className="status-actions">
                <button className="btn btn-ghost btn-lg" onClick={async () => {
                  const r = await fetch(`/api/orders/${orderId}/refund-request`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(await authHeaders(session)) }, body: '{}' });
                  const j = await r.json().catch(() => ({}));
                  setRefundMsg(r.ok ? t('refundRequested') : (j.error || t('fileTicket')));
                }}>{t('requestRefund')}</button>
                <a className="btn btn-ghost btn-lg" href="/#start">{t('newOrder')}</a>
              </div>
            </>}
            {data.results?.length > 0 && imgsLoaded < data.results.length && (
              <Loading compact label="" progress={(imgsLoaded / data.results.length) * 100} />
            )}
            {data.order.locked && data.results?.length > 0 && (
              <div className="status-actions">
                <button className="btn btn-primary btn-lg" onClick={async () => {
                  const token = new URLSearchParams(window.location.search).get('token') || '';
                  await invalidateLockedImages(orderId);
                  const r = await fetch(`/api/orders/${orderId}/unlock`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(await authHeaders(session)) }, body: JSON.stringify({ token }) });
                  const j = await r.json().catch(() => ({}));
                  if (j.url) window.location.href = j.url; else setError(j.error || 'Could not start checkout.');
                }}>{t('unlockBtn')}</button>
              </div>
            )}
            {data.results?.length > 0 && (
              <div className="gallery">
                {data.results.map((r, i) => (
                  <GalleryItem key={r.path} orderId={orderId} index={i} result={r} session={session}
                    guest={data.order.guest} onSettled={() => setImgsLoaded((n) => n + 1)} />
                ))}
              </div>
            )}
            <div className="status-actions">
              <GetHelpButton orderId={orderId} topic={status === 'failed' ? 'generation_failed' : status === 'ready' ? 'not_like_me' : tooLong ? 'taking_too_long' : undefined} />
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
    <main className="status-card legal-body">
      <h1>{privacy ? t('privacyTitle') : t('termsTitle')}</h1>
      <p className="muted">Effective / version: 2026-12-24. This page is provided in English; translations of key points in the app are for convenience and the English text controls. This is not legal advice.</p>
      {privacy ? <>
        <h2>1. Our promise</h2>
        <p><strong>We don't sell your images. We don't store your selfies after generation.</strong> Selfies you upload are used only to generate your headshots and are deleted from our storage when generation finishes or fails. Generated headshots are kept in your account until you delete the creation (My creations → Delete creation) or ask us to delete them.</p>
        <h2>2. What we collect</h2>
        <p>Account email; selfies you upload (temporarily, see §3); your chosen style/background/outfit, presentation and generation mode; order, payment-status and support-ticket records; and basic technical logs needed to run and secure the service. Payment card data is processed by Stripe — we never see or store your card number.</p>
        <h2>3. Selfie handling and deletion</h2>
        <p>Selfies are stored in a private bucket only while your order is being processed, then deleted automatically when generation completes or fails. Any per-user model adapter (LoRA) created during generation is deleted in the generation environment and is not retained or reused for anyone else. Because selfies are deleted, a failed order cannot be replayed or regenerated — you would need to start a new order and re-upload, or request a refund. If you abandon an unpaid order, contact support to delete its uploads sooner.</p>
        <h2>4. How we use data</h2>
        <p>Only to create and deliver your headshots, operate your account, process payment, provide support/refunds, prevent abuse, and comply with law. We do not sell personal data or images, do not use your selfies to train general models, and do not use them for advertising.</p>
        <h2>5. Processors</h2>
        <p>We share the minimum necessary data with processors that run the service: Supabase (auth/database/private storage), Stripe (payments), our AI generation providers (for example Cloudflare Workers AI and GPU compute used to run generation), our hosting provider, and email delivery if used. Providers process data only to provide their service to us.</p>
        <h2>6. Retention</h2>
        <p>Selfies: until generation finishes or fails, then deleted. Generated headshots: until you delete the creation or your account data is deleted on request. Order/payment/support records: as long as needed for accounting, tax, fraud prevention and legal obligations. Logs: limited period for security and debugging.</p>
        <h2>7. Your rights (GDPR / CCPA-CPRA and similar)</h2>
        <p>Depending on where you live, you may have rights to access, correct, export, restrict or delete your personal data, object to certain processing, and not be discriminated against for exercising privacy rights. We do not sell or share personal data for cross-context behavioral advertising. To exercise rights, file a <a className="link" href="/support">support ticket</a>; we may verify your identity via your account email. You may also delete generated headshots yourself at any time in My creations.</p>
        <h2>8. Security &amp; links</h2>
        <p>Storage buckets are private and results are delivered through expiring signed links. Keep your order link private — anyone with it can view that gallery. No system is perfectly secure; tell us promptly via support if you suspect unauthorized access.</p>
        <h2>9. Children</h2>
        <p>The service is for adults 18+. Do not upload photos of minors.</p>
        <h2>10. Changes &amp; contact</h2>
        <p>We may update this policy; the version you accepted is recorded with your order. Material changes will be posted here with a new effective date. Contact: <a className="link" href="/support">support</a>.</p>
      </> : <>
        <h2>1. Service</h2>
        <p>HeadshotProMax generates a pack of 8 AI headshots from selfies you upload, for a one-time $20 payment unless a different price is shown at checkout. No subscription. Generation typically takes 15–30 minutes but is not guaranteed.</p>
        <h2>2. Eligibility &amp; your uploads</h2>
        <p>You must be 18 or older. Only upload photos of yourself, or photos you have documented permission to use, and you represent you have all rights needed for us and our processors to process them to provide the service. You keep ownership of your uploads; you grant us a limited license to process them solely to generate and deliver your headshots.</p>
        <h2>3. Prohibited use</h2>
        <p>No impersonation, deepfake misuse, fraud, harassment, non-consensual imagery, photos of minors, or unlawful, deceptive or rights-infringing use. We may refuse, cancel or delete orders and accounts that violate these Terms.</p>
        <h2>4. AI output disclaimer</h2>
        <p>Outputs are AI-generated and may not be a perfect likeness; pose, expression, outfit, background and identity can vary or drift. Review outputs before professional use. You are responsible for how you use them and for any disclosures required where you use them.</p>
        <h2>5. Your headshots</h2>
        <p>Subject to payment and these Terms, you may use your generated headshots for personal and professional purposes. Generated headshots stay in your account until you delete the creation. Selfies are deleted after generation finishes or fails, as described in the Privacy Policy.</p>
        <h2>6. Failure, no replay, refunds</h2>
        <p><strong>If generation fails, we cannot replay or regenerate that order because your selfies are deleted and not stored.</strong> Your options are: create a support ticket, request a refund, or start a new order and re-upload your selfies. If generation fails entirely and you paid, you may request a refund to your original payment method via the failed order page or support. Admin/free/demo orders have no charge to refund. Partial delivery (some headshots delivered) may be remedied by support credit or partial refund at our discretion. Refund timing depends on Stripe and your bank.</p>
        <h2>7. Payment</h2>
        <p>Payments are processed by Stripe. Prices are in USD and taxes may apply. Chargebacks for delivered orders may result in account suspension.</p>
        <h2>8. Disclaimer &amp; liability limit</h2>
        <p>The service is provided “as is” without warranties of likeness, fitness or uninterrupted availability, to the maximum extent permitted by law. To the maximum extent permitted by law, our total liability for any claim is limited to the amount you paid for the order giving rise to the claim, and we are not liable for indirect, incidental or consequential damages. Nothing limits liability that cannot be limited by law.</p>
        <h2>9. Governing law &amp; disputes</h2>
        <p>These Terms are governed by the laws of the State of Washington, USA, without regard to conflict-of-laws rules. Before filing a claim, contact <a className="link" href="/support">support</a> so we can try to resolve it. Any dispute not resolved informally will be resolved by binding arbitration in Washington on an individual basis, except either party may bring qualifying claims in small-claims court or seek injunctive relief; class actions are waived to the extent permitted by law. <em>Placeholder venue/arbitration terms — review with counsel before relying on them.</em></p>
        <h2>10. Changes &amp; acceptance</h2>
        <p>We may update these Terms; the version you accepted is recorded with your order. Continued use after changes take effect means you accept the updated Terms. If any provision is unenforceable, the rest remains in effect.</p>
      </>}
    </main></div>
  );
}

function AuthPage() {
  const { t } = useI18n();
  const params = new URLSearchParams(window.location.search);
  const [mode, setMode] = useState(params.get('mode') === 'signup' ? 'signup' : 'login');
  const [email, setEmail] = useState(params.get('email') || '');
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
        {params.get('reason') === 'registered' && <p className="notice-note" role="alert">{t('registeredEmail')}</p>}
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
          </form>
        )}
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
  const { lang, t } = useI18n();
  const { session, user, authLoading, authError, supabase } = useAuth();
  const [orders, setOrders] = useState(null);
  const [adminView, setAdminView] = useState(false);
  const [error, setError] = useState('');
  // Pending creations (created/checkout/paid/queued/generating) show
  // immediately and auto-refresh every 10s until they settle.
  const PENDING = ['created', 'checkout_started', 'paid', 'queued_for_generation', 'generating'];
  const hasPending = orders?.some((o) => PENDING.includes(o.status));
  useEffect(() => {
    if (!session) return;
    let live = true;
    const load = async () => {
      try {
        const res = await fetch('/api/my/orders', { headers: await authHeaders(session) });
        const json = await res.json();
        if (!res.ok) throw new Error(json.error || 'Could not load your creations.');
        if (live) { setOrders(json.orders); setAdminView(Boolean(json.admin_view)); setError(''); }
      } catch (err) { if (live) setError(err.message); }
    };
    load();
    const timer = setInterval(() => { if (!document.hidden) load(); }, 10000);
    return () => { live = false; clearInterval(timer); };
  }, [session?.access_token]);
  return (
    <div className="status-page">
      <SiteNav user={user} supabase={supabase} current="my" />
      <main className="admin-card">
        <h1>{t('my')}</h1>
        {adminView && <p className="admin-view-note">{t('adminAllOrders')}</p>}
        {authLoading && <Loading compact label={t('loading')} />}
        {!authLoading && authError && !user && <p className="notice-note">{t('loginUnavailable')}</p>}
        {!authLoading && !authError && !user && (
          <><p>{t('loginToSee')}</p>
          <a className="btn btn-primary btn-lg" href="/login?next=/my">{t('login')}</a></>
        )}
        {user && error && <p className="error">{error}</p>}
        {user && !error && orders === null && (
          <div className="creations-loading">
            <Loading compact label={t('loadingCreations')} />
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
          const pending = PENDING.includes(o.status) && !ready;
          const label = ready ? t('completed') : failed ? t('failed') : t('generatingBadge');
          const modeLabel = o.generation_mode === 'face_tower' ? t('faceTower') : t('lora');
          const href = `/?order=${o.id}`;
          return (
          <article key={o.id} className="creation-card creation-row">
            {/* Whole card is clickable via the View link's stretched overlay
                (see .creation-view::after); thumb is not a separate link. */}
            <div className="creation-thumb" aria-hidden="true">
              {o.results?.[0]
                ? <CachedImg cacheKey={resultCacheKey(o.id, 0, o.results[0].locked)} src={o.results[0].url}
                    headers={session?.access_token ? { Authorization: `Bearer ${session.access_token}` } : {}}
                    alt="" loading="lazy" />
                : pending
                  ? <span className="creation-thumb-placeholder" aria-hidden="true"><span className="spinner creation-spinner" /></span>
                  : <span className="creation-thumb-placeholder" aria-hidden="true">{failed ? '!' : '◌'}</span>}
            </div>
            <div className="creation-main">
              <h2>{o.style} {t('headshotsSuffix')}</h2>
              <div className="creation-badges">
                <span className={`badge badge-${ready ? 'ready' : failed ? 'failed' : 'generating'}`}>{label}</span>
                <span className="badge badge-mode">{modeLabel}</span>
              </div>
              <p className="creation-date">
                <time dateTime={o.created_at}>{formatTimestamp(o.created_at, lang)}</time>
              </p>
            </div>
            <div className="creation-actions">
              <a className="btn btn-primary creation-view" href={href}>
                {t('view')}
              </a>
              <a className="creation-help-link" href={supportHref(o.id, failed ? 'generation_failed' : ready ? 'not_like_me' : pending && (Date.now() - Date.parse(o.created_at)) > 30 * 60000 ? 'taking_too_long' : undefined)}>
                🛟 {t('getHelp')}
              </a>
            </div>
          </article>
          );
        })}
      </main>
    </div>
  );
}


// Clickable ticket thread: expand, read replies, type a reply, close/reopen own ticket (admin: any).
function TicketCard({ ticket, session, isAdmin = false, onChange }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [reply, setReply] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const [err, setErr] = useState('');
  const replies = ticket.replies || [];
  async function call(url, opts) {
    const r = await fetch(url, { ...opts, headers: { 'Content-Type': 'application/json', ...(await authHeaders(session)) } });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || `Request failed (${r.status})`);
    return j;
  }
  async function sendReply(e) {
    e.preventDefault(); if (!reply.trim() || busy) return;
    setBusy(true); setErr(''); setMsg('');
    try {
      const url = isAdmin ? `/api/admin/tickets/${ticket.id}/reply` : `/api/support/tickets/${ticket.id}/reply`;
      const j = await call(url, { method: 'POST', body: JSON.stringify({ message: reply.trim() }) });
      onChange({ ...ticket, status: isAdmin ? ticket.status : 'open', replies: [...replies, j.reply] });
      setReply(''); setMsg(t('replySent'));
    } catch (e2) { setErr(e2.message); }
    setBusy(false);
  }
  async function toggleStatus() {
    if (busy) return; setBusy(true); setErr(''); setMsg('');
    const next = ticket.status === 'open' ? 'closed' : 'open';
    try {
      await call(isAdmin ? `/api/admin/tickets/${ticket.id}` : `/api/support/tickets/${ticket.id}`, { method: 'PATCH', body: JSON.stringify({ status: next }) });
      onChange({ ...ticket, status: next }); setMsg(t('ticketUpdated'));
    } catch (e2) { setErr(e2.message); }
    setBusy(false);
  }
  return (
    <section className="creation-card ticket-card">
      <button type="button" className="ticket-head" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span><span className={`badge ${ticket.status === 'open' ? 'badge-generating' : 'badge-ready'}`}>{ticket.status}</span>{' '}
          <strong>{ticket.subject}</strong>{replies.length ? <span className="muted"> · {replies.length} {t('replies')}</span> : ''}<br />
          <span className="muted">{isAdmin ? `${ticket.email} · ` : ''}{new Date(ticket.created_at).toLocaleString()}{ticket.order_id ? ` · order ${String(ticket.order_id).slice(0, 8)}…` : ''}</span></span>
        <span className="ticket-toggle">{open ? '▲' : '▼'} {t('clickToOpen')}</span>
      </button>
      {open && (<div className="ticket-thread">
        <div className="ticket-bubble"><strong>{isAdmin ? ticket.email : t('you')}</strong><p className="ticket-message">{ticket.message}</p></div>
        {replies.map((r) => (
          <div key={r.id} className={`ticket-bubble ${r.from === 'admin' ? 'ticket-bubble-admin' : ''}`}>
            <strong>{r.from === 'admin' ? t('supportReply') : t('you')}</strong>
            <span className="muted"> · {new Date(r.created_at).toLocaleString()}</span>
            <p className="ticket-message">{r.message}</p>
          </div>
        ))}
        <form className="ticket-reply-form" onSubmit={sendReply}>
          <textarea rows={3} maxLength={4000} value={reply} onChange={(e) => setReply(e.target.value)} placeholder={t('replyPh')} aria-label={t('reply')} />
          <div className="ticket-actions">
            <button className="btn btn-primary" disabled={busy || !reply.trim()} aria-busy={busy}>{busy ? t('sending') : t('sendReply')}</button>
            <button type="button" className="btn btn-ghost" disabled={busy} onClick={toggleStatus}>{ticket.status === 'open' ? t('closeTicket') : t('reopenTicket')}</button>
          </div>
        </form>
        {msg && <p className="green-banner" role="status">{msg}</p>}
        {err && <p className="error" role="alert">{err}</p>}
      </div>)}
    </section>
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
            {loading && !data && <Loading compact label={t('loadingLogs')} />}
            {data && <>
              <h2 className="admin-h2">{t('supportTickets')} ({tickets?.length ?? '…'})</h2>
              {tickets?.length === 0 && <p className="muted">{t('noTickets')}</p>}
              {tickets?.map((ticket) => (
                <TicketCard key={ticket.id} ticket={ticket} session={session} isAdmin
                  onChange={(updated) => setTickets((prev) => prev.map((x) => x.id === updated.id ? updated : x))} />
              ))}
              <h2 className="admin-h2">{t('orders')} ({data.orders.length})</h2>
              <div className="table-wrap"><table className="logs-table">
                <thead><tr><th>Created</th><th>Email</th><th>Status</th><th>Look</th><th>Paid</th><th>Photos</th><th>Results</th><th>Refund</th><th>Error</th></tr></thead>
                <tbody>
                  {data.orders.map((o) => (
                    <tr key={o.id}>
                      <td>{fmt(o.created_at)}</td><td>{o.email}</td>
                      <td><span className={`badge badge-${o.status}`}>{o.status}</span></td>
                      <td>{o.style} / {o.background} / {o.outfit}{o.presentation ? ` / ${o.presentation}` : ''}{o.generation_mode ? ` / ${o.generation_mode}` : ''}</td>
                      <td>{o.admin ? 'admin $0' : o.paid ? `$${(o.amount_cents/100).toFixed(2)}` : '—'}</td>
                      <td>{o.uploads}</td><td>{o.results}</td>
                      <td>{o.refund_status ? <span className="badge">{o.refund_status}</span> : null}{' '}
                        <button className="btn btn-ghost" onClick={async () => {
                          if (!window.confirm('Issue refund for this order?')) return;
                          const r = await fetch(`/api/admin/orders/${o.id}/refund`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(await authHeaders(session)) }, body: '{}' });
                          const j = await r.json().catch(() => ({}));
                          window.alert(j.message || j.refund_status || j.error || 'Done');
                          load();
                        }}>Refund</button></td>
                      <td className="cell-error">{o.error || ''}</td>
                    </tr>
                  ))}
                  {!data.orders.length && <tr><td colSpan="9">{t('noOrders')}</td></tr>}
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
  const initialTopic = SUPPORT_TOPICS.find((x) => x.id === params.get('topic'))
    || SUPPORT_TOPICS.find((x) => t(x.label) === params.get('subject')) || null;
  const [email, setEmail] = useState('');
  const [topic, setTopic] = useState(initialTopic?.id || '');
  const [subject, setSubject] = useState(params.get('subject') || (initialTopic ? t(initialTopic.label) : ''));
  const [message, setMessage] = useState(initialTopic?.msg ? t(initialTopic.msg) : '');
  const [orderId, setOrderId] = useState(params.get('order') || '');
  const backOrderId = params.get('order') || '';
  const backToken = params.get('token') || '';
  const creationHref = backOrderId
    ? `/?order=${encodeURIComponent(backOrderId)}${backToken ? `&token=${encodeURIComponent(backToken)}` : ''}`
    : '';
  function pickTopic(x) {
    setTopic(x.id);
    setSubject(t(x.label));
    // Replace message only if untouched/template, keep anything user typed.
    const templates = SUPPORT_TOPICS.filter((y) => y.msg).map((y) => t(y.msg));
    if (!message.trim() || templates.includes(message)) setMessage(x.msg ? t(x.msg) : '');
  }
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
      setSent(json.ticket); setSubject(''); setMessage(''); setTopic('');
    } catch (err) { setError(err.message); }
    setBusy(false);
  }
  return (
    <div className="status-page">
      <SiteNav user={user} supabase={supabase} current="support" />
      <main className="status-card auth-card support-card">
        <div className="status-actions support-back">
          {creationHref
            ? <a className="btn btn-primary" href={creationHref}>{t('backToCreation')}</a>
            : <a className="btn btn-ghost" href="/my">{t('backToMyCreations')}</a>}
        </div>
        <h1>{t('contactSupport')}</h1>
        <p className="muted">{t('supportNote')}</p>
        {sent ? (
          <>
            <div className="green-banner" role="status"><strong>{t('ticketSent')}</strong><span>{t('ticketRef',{ref:sent.id.slice(0,8),email})}</span></div>
            <div className="status-actions">
              <button className="btn btn-ghost btn-lg" onClick={() => setSent(null)}>{t('sendAnother')}</button>
            </div>
          </>
        ) : (
          <form className="auth-form" onSubmit={submit}>
            <label>{t('email')}<input type="email" required autoComplete="email" value={email} disabled={!!user}
              onChange={(e) => setEmail(e.target.value)} placeholder="you@example.com" /></label>
            <fieldset className="topic-fieldset">
              <legend>{t('topic')}</legend>
              <div className="topic-chips">
                {SUPPORT_TOPICS.map((x) => (
                  <button key={x.id} type="button" aria-pressed={topic === x.id}
                    className={`topic-chip${topic === x.id ? ' selected' : ''}`} onClick={() => pickTopic(x)}>
                    {t(x.label)}
                  </button>
                ))}
              </div>
            </fieldset>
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
          </form>
        )}
        {user && mine === null && <Loading compact label={t('loadingTickets')} />}
        {user && mine?.length > 0 && (
          <>
            <h2 className="admin-h2">{t('yourTickets')}</h2>
            {mine.map((ticket) => (
              <TicketCard key={ticket.id} ticket={ticket} session={session}
                onChange={(updated) => setMine((prev) => prev.map((x) => x.id === updated.id ? updated : x))} />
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
      </main>
    </div>
  );
}
