-- HeadshotProMax Supabase schema
-- Run in Supabase Dashboard -> SQL Editor -> New query -> paste -> Run.
-- Then create two PRIVATE storage buckets (Storage -> New bucket, Public = OFF):
--   selfies   (uploaded user photos)
--   results   (generated headshots)
-- The Express server uses the service-role key, which bypasses RLS.
-- RLS below protects data from the anon/authenticated keys.

create extension if not exists pgcrypto;

-- Order lifecycle: created -> uploaded -> checkout_started -> paid
--   -> queued_for_generation -> generating -> ready | failed
create table if not exists public.orders (
  id uuid primary key default gen_random_uuid(),
  email text not null,
  user_id uuid references auth.users (id) on delete set null,
  style text not null default 'corporate',
  background text not null default 'studio gray',
  outfit text not null default 'business suit',
  status text not null default 'created'
    check (status in ('created','uploaded','checkout_started','paid',
                      'queued_for_generation','generating','ready','failed',
                      'pending','refunded')),
  amount_cents integer not null default 2000,
  package_id text not null default 'headshot-pack-8',
  credits integer not null default 8,
  currency text not null default 'usd',
  metadata jsonb not null default '{}'::jsonb,
  stripe_session_id text,
  stripe_payment_intent_id text,
  access_token_hash text,
  paid_at timestamptz,
  provider_prediction_id text,
  upload_paths text[] default '{}',
  result_paths text[] default '{}',
  error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- Schema-drift fixes for tables created before these columns existed
-- (create-table-if-not-exists does not add columns). Safe to re-run.
alter table public.orders add column if not exists user_id uuid references auth.users (id) on delete set null;
alter table public.orders add column if not exists stripe_session_id text;
alter table public.orders add column if not exists provider_prediction_id text;
alter table public.orders add column if not exists upload_paths text[] default '{}';
alter table public.orders add column if not exists result_paths text[] default '{}';
alter table public.orders add column if not exists error text;
alter table public.orders add column if not exists amount_cents integer not null default 2000;
alter table public.orders add column if not exists created_at timestamptz not null default now();
alter table public.orders add column if not exists updated_at timestamptz not null default now();
-- Live table (2026-12-21) had a different orders schema: no style/background/
-- outfit columns, package_id NOT NULL without default, and a status check
-- allowing only pending/paid/failed/refunded -- every order insert failed.
alter table public.orders add column if not exists style text not null default 'corporate';
alter table public.orders add column if not exists background text not null default 'studio gray';
alter table public.orders add column if not exists outfit text not null default 'business suit';
alter table public.orders add column if not exists package_id text not null default 'headshot-pack-8';
alter table public.orders add column if not exists credits integer not null default 8;
alter table public.orders add column if not exists currency text not null default 'usd';
alter table public.orders add column if not exists metadata jsonb not null default '{}'::jsonb;
alter table public.orders add column if not exists stripe_payment_intent_id text;
alter table public.orders add column if not exists access_token_hash text;
alter table public.orders add column if not exists paid_at timestamptz;
alter table public.orders alter column package_id set default 'headshot-pack-8';
alter table public.orders alter column metadata set default '{}'::jsonb;
alter table public.orders drop constraint if exists orders_status_check;
alter table public.orders add constraint orders_status_check
  check (status in ('created','uploaded','checkout_started','paid',
                    'queued_for_generation','generating','ready','failed',
                    'pending','refunded'));

create table if not exists public.uploads (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null references public.orders (id) on delete cascade,
  storage_path text not null,          -- path inside private 'selfies' bucket
  created_at timestamptz not null default now()
);

create table if not exists public.results (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null references public.orders (id) on delete cascade,
  storage_path text not null,          -- path inside private 'results' bucket
  created_at timestamptz not null default now()
);

create table if not exists public.profiles (
  id uuid primary key references auth.users (id) on delete cascade,
  email text,
  display_name text,
  created_at timestamptz not null default now()
);

-- Support tickets from /support (server inserts via service role; admin reads
-- via /api/admin/tickets). Safe to re-run.
create table if not exists public.support_tickets (
  id uuid primary key default gen_random_uuid(),
  email text not null,
  user_id uuid references auth.users (id) on delete set null,
  subject text not null,
  message text not null,
  order_id text,
  status text not null default 'open' check (status in ('open','closed')),
  replies jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table public.support_tickets add column if not exists replies jsonb not null default '[]'::jsonb;
create index if not exists support_tickets_created_idx on public.support_tickets (created_at desc);
create index if not exists support_tickets_status_idx on public.support_tickets (status);
alter table public.support_tickets enable row level security;
drop policy if exists "users read own tickets" on public.support_tickets;
create policy "users read own tickets" on public.support_tickets
  for select to authenticated using (auth.uid() = user_id);
-- No anon/authenticated insert/update policies: the server (service role)
-- creates tickets and the admin API changes status.

-- Creation/generation event log, written by the server (service role),
-- read only via the admin API. Safe to re-run; add this table by re-running
-- this whole file in the SQL Editor.
create table if not exists public.generation_logs (
  id uuid primary key default gen_random_uuid(),
  order_id uuid references public.orders (id) on delete cascade,
  event text not null,
  detail text,
  created_at timestamptz not null default now()
);

create index if not exists orders_email_idx on public.orders (email);
create index if not exists generation_logs_order_idx on public.generation_logs (order_id);
create index if not exists generation_logs_created_idx on public.generation_logs (created_at desc);
create index if not exists orders_status_idx on public.orders (status);
create index if not exists uploads_order_idx on public.uploads (order_id);
create index if not exists results_order_idx on public.results (order_id);

-- Row Level Security: no public access. The server (service role) does everything.
-- Authenticated users may read only their own orders/profile if you add login later.
alter table public.orders enable row level security;
alter table public.uploads enable row level security;
alter table public.results enable row level security;
alter table public.profiles enable row level security;
-- No policies on generation_logs: only the service role (server/admin API) reads it.
alter table public.generation_logs enable row level security;

drop policy if exists "users read own orders" on public.orders;
create policy "users read own orders" on public.orders
  for select to authenticated using (auth.uid() = user_id);

drop policy if exists "users read own profile" on public.profiles;
create policy "users read own profile" on public.profiles
  for select to authenticated using (auth.uid() = id);

drop policy if exists "users update own profile" on public.profiles;
create policy "users update own profile" on public.profiles
  for update to authenticated using (auth.uid() = id);

-- Storage buckets (private). Safe to re-run.
insert into storage.buckets (id, name, public)
values ('selfies', 'selfies', false), ('results', 'results', false)
on conflict (id) do update set public = false;

-- No storage policies for anon/authenticated: only the service role (server)
-- reads/writes, and it hands out short-lived signed URLs for downloads.
