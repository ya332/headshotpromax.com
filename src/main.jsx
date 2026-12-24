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

createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    <TopLoadingBar />
    <App />
  </React.StrictMode>,
);
