import { useEffect, useRef, useState } from 'react';
import { useI18n } from './i18n.js';

// YouTube-style global loading bar fixed over the top edge of the nav.
// Starts on any button/link click, form submit, navigation, and async
// action (mutating fetch / XHR upload); trickles toward ~85%, then
// completes to 100% and fades when everything settles.
let pending = 0;
let pulseUntil = 0;
const listeners = new Set();
function emit() { listeners.forEach((fn) => fn()); }
export function topBarStart() { pending += 1; emit(); }
export function topBarDone() { pending = Math.max(0, pending - 1); emit(); }
function pulse(ms = 550) { pulseUntil = Math.max(pulseUntil, Date.now() + ms); emit(); setTimeout(emit, ms + 30); }
const isActive = () => pending > 0 || Date.now() < pulseUntil;

let installed = false;
export function installTopLoadingBar() {
  if (installed || typeof window === 'undefined') return;
  installed = true;

  // Any button / link / clickable control click.
  document.addEventListener('click', (e) => {
    const el = e.target.closest?.('button, a, [role="button"], input[type="submit"], input[type="button"], select, summary, .topic-chip, .style-card, .dropzone');
    if (!el || el.disabled || el.getAttribute?.('aria-disabled') === 'true') return;
    pulse(el.tagName === 'A' ? 900 : 550); // navigation: hold until page swap
  }, true);
  document.addEventListener('submit', () => pulse(900), true);
  document.addEventListener('change', (e) => {
    if (e.target.matches?.('select, input[type="file"]')) pulse(550);
  }, true);
  window.addEventListener('popstate', () => pulse(550));
  window.addEventListener('hashchange', () => pulse(450));
  window.addEventListener('beforeunload', () => { pulseUntil = Date.now() + 10000; emit(); });

  // Async actions: mutating fetches + key data loads. Background polls,
  // geo/config and cached image fetches are excluded so the bar doesn't flash.
  const origFetch = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input?.url || '';
    const method = (init?.method || (typeof input !== 'string' && input?.method) || 'GET').toUpperCase();
    const track = method !== 'GET'
      || /\/api\/(my\/orders|admin\/|support\/tickets)/.test(url);
    if (track) topBarStart();
    try { return await origFetch(input, init); }
    finally { if (track) topBarDone(); }
  };

  // XHR (selfie uploads with progress).
  const origSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.send = function (...args) {
    topBarStart();
    this.addEventListener('loadend', () => topBarDone(), { once: true });
    return origSend.apply(this, args);
  };
}

export function TopLoadingBar() {
  const { t } = useI18n();
  const [state, setState] = useState('idle'); // idle | active | completing
  const [progress, setProgress] = useState(0);
  const timers = useRef([]);

  useEffect(() => {
    installTopLoadingBar();
    const clear = () => { timers.current.forEach(clearInterval); timers.current.forEach(clearTimeout); timers.current = []; };
    const check = () => {
      if (isActive()) {
        setState((s) => (s === 'active' ? s : 'active'));
        setProgress((p) => (p > 0 && p < 100 ? p : 12));
      } else {
        setState((s) => {
          if (s !== 'active') return s;
          setProgress(100);
          timers.current.push(setTimeout(() => { setState('idle'); setProgress(0); }, 320));
          return 'completing';
        });
      }
    };
    listeners.add(check);
    pulse(650); // initial page load
    const trickle = setInterval(() => {
      if (isActive()) setProgress((p) => (p >= 85 ? p : p + Math.max(1, (85 - p) * 0.08)));
    }, 180);
    timers.current.push(trickle);
    return () => { listeners.delete(check); clear(); };
  }, []);

  if (state === 'idle') return null;
  return (
    <div className={`top-loading-bar${state === 'completing' ? ' completing' : ''}`}
      role="progressbar" aria-label={t('pageLoading')} aria-busy={state === 'active'}
      aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(progress)}>
      <span style={{ width: `${progress}%` }} />
    </div>
  );
}
