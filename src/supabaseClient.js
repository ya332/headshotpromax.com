import { createClient } from '@supabase/supabase-js';

// Browser Supabase client for Auth only (email/password sign up + login).
// Uses the public anon key; all data access still goes through our API.
// VITE_* vars are baked in at build time — set them in Render env and redeploy.
const url = import.meta.env.VITE_SUPABASE_URL;
const anonKey = import.meta.env.VITE_SUPABASE_ANON_KEY;

export const authConfigured = Boolean(url && anonKey);
export const supabase = authConfigured
  ? createClient(url, anonKey, {
      auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true },
    })
  : null;
