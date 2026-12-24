// Persist the in-progress creation (selfies + look) across login.
// Files live in IndexedDB on this device only; cleared after a successful
// upload, so logging in never forces a re-upload.
const DB_NAME = 'headshotpromax';
const STORE = 'drafts';
const KEY = 'create-draft';
const MAX_AGE_MS = 24 * 60 * 60 * 1000;

export function draftRecord({ files, style, background, outfit, presentation, generationMode, guestEmail, legalAccepted }) {
  return {
    savedAt: Date.now(),
    style, background, outfit, presentation: presentation || '', generationMode: generationMode || 'lora',
    guestEmail: guestEmail || '', legalAccepted: Boolean(legalAccepted),
    files: files.map((f) => ({ name: f.name, type: f.type, lastModified: f.lastModified, blob: f })),
  };
}

export function filesFromDraft(record, FileCtor = globalThis.File) {
  if (!record || !Array.isArray(record.files)) return [];
  return record.files
    .filter((f) => f && f.blob)
    .map((f) => new FileCtor([f.blob], f.name || 'selfie.jpg', {
      type: f.type || f.blob.type || 'image/jpeg',
      lastModified: f.lastModified || Date.now(),
    }));
}

export function isFreshDraft(record, now = Date.now()) {
  return Boolean(record && record.savedAt && now - record.savedAt < MAX_AGE_MS);
}

function openDb() {
  return new Promise((resolve, reject) => {
    if (!globalThis.indexedDB) return reject(new Error('IndexedDB unavailable'));
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => { req.result.createObjectStore(STORE); };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function tx(mode, run) {
  const db = await openDb();
  try {
    return await new Promise((resolve, reject) => {
      const t = db.transaction(STORE, mode);
      const req = run(t.objectStore(STORE));
      t.oncomplete = () => resolve(req?.result);
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error);
    });
  } finally { db.close(); }
}

export async function saveDraft(draft) {
  try { await tx('readwrite', (s) => s.put(draftRecord(draft), KEY)); return true; }
  catch { return false; }
}

export async function loadDraft() {
  try {
    const record = await tx('readonly', (s) => s.get(KEY));
    if (!isFreshDraft(record)) { if (record) await clearDraft(); return null; }
    const files = filesFromDraft(record);
    if (!files.length && !record.style) return null;
    return { files, style: record.style, background: record.background, outfit: record.outfit, presentation: record.presentation || '', generationMode: record.generationMode || 'lora', guestEmail: record.guestEmail || '', legalAccepted: Boolean(record.legalAccepted) };
  } catch { return null; }
}

export async function clearDraft() {
  try { await tx('readwrite', (s) => s.delete(KEY)); } catch { /* best effort */ }
}
