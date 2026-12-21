import { createClient } from '@supabase/supabase-js';

// Browser Supabase client for Auth only (email/password sign up + login).
// Config is fetched at runtime from /api/config (public anon key only), so
// no build-time env vars are needed.
let clientPromise = null;

export function getSupabase() {
  if (!clientPromise) {
    clientPromise = fetch('/api/config')
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error('config'))))
      .then(({ supabaseUrl, supabaseAnonKey }) => {
        if (!supabaseUrl || !supabaseAnonKey) return null;
        return createClient(supabaseUrl, supabaseAnonKey, {
          auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true },
        });
      })
      .catch(() => null);
  }
  return clientPromise;
}
