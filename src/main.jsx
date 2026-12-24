import React from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.jsx';
import { TopLoadingBar, installTopLoadingBar } from './topLoadingBar.jsx';
installTopLoadingBar();
import './styles.css';

// Cache-first images/static assets on device (see public/sw.js).
if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js', { updateViaCache: 'none' }).catch(() => {});
  });
}

try {
  createRoot(document.getElementById('root')).render(
    <React.StrictMode>
      <TopLoadingBar />
      <App />
    </React.StrictMode>,
  );
  // React has taken over #root (prerender replaced): drop the boot splash
  // after first paint so users never see unstyled prerender text.
  requestAnimationFrame(() => requestAnimationFrame(() => {
    clearTimeout(window.__hpmBootTimer);
    document.documentElement.classList.add('app-mounted');
    document.getElementById('boot-splash')?.remove();
  }));
} catch (err) {
  // Bundle/app failed: reveal the styled prerender instead of a blank page.
  clearTimeout(window.__hpmBootTimer);
  document.documentElement.classList.add('boot-failed');
  document.getElementById('boot-splash')?.remove();
  throw err;
}
