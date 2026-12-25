-- AutoFlow IR · PostgreSQL 15+ (Supabase-compatible) · schema v2
-- Plain Postgres only: no extensions, no enum types. pg_dump moves it to any host unchanged.
-- uuid ids · timestamptz (UTC) · money as integer minor units.
-- updated_at is maintained by the app layer.

-- ================= identity & tenancy =================
create table users (
  id            uuid primary key default gen_random_uuid(),
  email         text not null,
  password_hash text not null,
  full_name     text not null,
  role          text not null default 'member' check (role in ('admin','member')),
  status        text not null default 'active' check (status in ('active','disabled')),
  locale        text not null default 'fa',
  last_login_at timestamptz,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  deleted_at    timestamptz
);
create unique index users_email_uniq on users (lower(email));

create table workspaces (
  id         uuid primary key default gen_random_uuid(),
  name       text not null,
  slug       text not null,
  settings   jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index workspaces_slug_uniq on workspaces (slug);

create table workspace_members (
  workspace_id uuid not null references workspaces(id) on delete cascade,
  user_id      uuid not null references users(id) on delete cascade,
  role         text not null default 'editor'
                 check (role in ('owner','admin','editor','viewer')),
  created_at   timestamptz not null default now(),
  primary key (workspace_id, user_id)
);

create table sessions (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null references users(id) on delete cascade,
  token_hash  text not null,
  expires_at  timestamptz not null,
  revoked_at  timestamptz,
  ip_hash     text,
  user_agent  text,
  created_at  timestamptz not null default now()
);
create index sessions_user_idx on sessions (user_id) where revoked_at is null;

-- ================= secrets =================
create table credentials (
  id           uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  name         text not null,
  type         text not null check (type in ('telegram_bot','github_pat','http_secret',
                                            'zarinpal','crypto_wallet','api_key')),
  sealed       text not null,
  metadata     jsonb not null default '{}'::jsonb,
  created_by   uuid references users(id) on delete set null,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);
create index credentials_ws_idx on credentials (workspace_id, type);
create unique index credentials_id_ws_uniq on credentials (id, workspace_id);

-- ================= automation =================
create table workflows (
  id                  uuid primary key default gen_random_uuid(),
  workspace_id        uuid not null references workspaces(id) on delete cascade,
  name                text not null,
  slug                text not null,
  description         text,
  status              text not null default 'draft'
                        check (status in ('draft','active','paused','archived')),
  version             int   not null default 1,
  definition          jsonb not null,
  definition_hash     text  not null,
  origin              jsonb not null default '{}'::jsonb,
  github_sync_enabled boolean not null default false,
  github_repo         text,
  github_branch       text,
  github_path         text,
  github_commit_sha   text,
  github_credential_id uuid references credentials(id) on delete set null,
  sync_state          text not null default 'off'
                        check (sync_state in ('off','synced','pending_push','conflict')),
  last_synced_at      timestamptz,
  created_by          uuid references users(id) on delete set null,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now()
);
create unique index workflows_slug_uniq on workflows (workspace_id, slug);
create index workflows_ws_idx on workflows (workspace_id, status);

create table nodes (
  id                uuid primary key default gen_random_uuid(),
  workflow_id       uuid not null references workflows(id) on delete cascade,
  key               text not null,
  type              text not null,
  name              text not null,
  position_x        real   not null default 0,
  position_y        real   not null default 0,
  config            jsonb  not null default '{}'::jsonb,
  webhook_path      text,
  credential_id     uuid references credentials(id) on delete set null,
  cron              text,
  cron_timezone     text,
  cron_next_run_at  timestamptz,
  cron_last_run_for timestamptz,
  updated_at        timestamptz not null default now(),
  unique (workflow_id, key)
);
create unique index nodes_webhook_path_uniq on nodes (webhook_path) where webhook_path is not null;
create index nodes_cron_due_idx on nodes (cron_next_run_at) where cron_next_run_at is not null;
create index nodes_type_idx on nodes (type);

create table executions (
  id               uuid primary key default gen_random_uuid(),
  workspace_id     uuid not null references workspaces(id) on delete cascade,
  workflow_id      uuid not null references workflows(id) on delete cascade,
  workflow_version int  not null,
  snapshot         jsonb not null,
  status           text not null default 'queued'
                     check (status in ('queued','running','waiting','success','error','canceled')),
  trigger_type     text not null check (trigger_type in ('webhook','schedule','telegram','github','manual')),
  trigger_node     text not null,
  mode             text not null default 'live' check (mode in ('live','test')),
  payload          jsonb not null default '{}'::jsonb,
  cursor           jsonb not null default '{}'::jsonb,
  next_run_at      timestamptz,
  error            jsonb,
  started_at       timestamptz,
  finished_at      timestamptz,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now()
);
create index executions_ws_idx on executions (workspace_id, created_at desc);
create index executions_wf_idx on executions (workflow_id, created_at desc);

create table execution_steps (
  id           uuid primary key default gen_random_uuid(),
  execution_id uuid not null references executions(id) on delete cascade,
  seq          int  not null,
  node_key     text not null,
  node_type    text not null,
  attempt      int  not null default 1,
  status       text not null check (status in ('queued','running','success','error','skipped')),
  input        jsonb,
  output       jsonb,
  error        jsonb,
  started_at   timestamptz,
  finished_at  timestamptz,
  duration_ms  int,
  unique (execution_id, seq)
);

create table webhook_events (
  id           uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  source       text not null check (source in ('telegram','github','custom')),
  event_id     text not null,
  signature_ok boolean not null default false,
  payload      jsonb not null,
  status       text not null default 'received'
                 check (status in ('received','processed','ignored','failed')),
  execution_id uuid references executions(id) on delete set null,
  error        text,
  received_at  timestamptz not null default now(),
  unique (workspace_id, source, event_id)
);
create index webhook_events_retention_idx on webhook_events (received_at);

-- ================= job queue (Postgres-backed) =================
create table jobs (
  id              bigint generated by default as identity primary key,
  workspace_id    uuid references workspaces(id) on delete cascade,
  execution_id    uuid references executions(id) on delete cascade,
  type            text not null,
  payload         jsonb not null default '{}'::jsonb,
  status          text not null default 'queued'
                    check (status in ('queued','running','completed','failed','canceled')),
  priority        int  not null default 100,
  run_at          timestamptz not null default now(),
  attempts        int  not null default 0,
  max_attempts    int  not null default 3 check (max_attempts between 1 and 20),
  timeout_after   interval not null default '2 minutes',
  locked_by       text,
  locked_at       timestamptz,
  idempotency_key text,
  last_error      text,
  started_at      timestamptz,
  finished_at     timestamptz,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);
create index jobs_ready_idx on jobs (priority desc, run_at, id) where status = 'queued';
create index jobs_stuck_idx on jobs (locked_at) where status = 'running';
create index jobs_execution_idx on jobs (execution_id) where execution_id is not null;
create unique index jobs_idem_uniq on jobs (type, idempotency_key) where idempotency_key is not null;

create table rate_limits (
  key          text primary key,
  window_start timestamptz not null,
  hits         int not null,
  expires_at   timestamptz not null
);
create index rate_limits_expiry_idx on rate_limits (expires_at);

-- ================= CRM =================
create table crm_contacts (
  id                  uuid primary key default gen_random_uuid(),
  workspace_id        uuid not null references workspaces(id) on delete cascade,
  owner_id            uuid references users(id) on delete set null,
  first_name          text not null,
  last_name           text,
  email               text,
  phone               text,
  company             text,
  job_title           text,
  telegram_id         text,
  status              text not null default 'lead'
                        check (status in ('lead','active','customer','churned','archived')),
  source              text,
  tags                text[] not null default '{}',
  custom_fields       jsonb not null default '{}'::jsonb,
  last_interaction_at timestamptz,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now()
);
create index crm_contacts_ws_idx     on crm_contacts (workspace_id, status);
create index crm_contacts_email_idx  on crm_contacts (workspace_id, lower(email)) where email is not null;
create index crm_contacts_phone_idx  on crm_contacts (workspace_id, phone) where phone is not null;
create index crm_contacts_tg_idx     on crm_contacts (workspace_id, telegram_id) where telegram_id is not null;
create index crm_contacts_tags_idx   on crm_contacts using gin (tags);
create index crm_contacts_cf_idx     on crm_contacts using gin (custom_fields jsonb_path_ops);

create table crm_pipelines (
  id           uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  name         text not null,
  slug         text not null,
  currency     char(3) not null default 'IRR',
  is_default   boolean not null default false,
  position     int not null default 0,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  unique (workspace_id, slug)
);

create table crm_stages (
  id          uuid primary key default gen_random_uuid(),
  pipeline_id uuid not null references crm_pipelines(id) on delete cascade,
  name        text not null,
  position    int not null,
  probability numeric(5,2) not null default 0 check (probability between 0 and 100),
  kind        text not null default 'open' check (kind in ('open','won','lost')),
  unique (pipeline_id, position)
);

create table crm_deals (
  id                  uuid primary key default gen_random_uuid(),
  workspace_id        uuid not null references workspaces(id) on delete cascade,
  pipeline_id         uuid not null references crm_pipelines(id) on delete restrict,
  stage_id            uuid not null references crm_stages(id) on delete restrict,
  contact_id          uuid references crm_contacts(id) on delete set null,
  owner_id            uuid references users(id) on delete set null,
  title               text not null,
  value_minor         bigint not null default 0 check (value_minor >= 0),
  currency            char(3) not null default 'IRR',
  expected_close_date date,
  status              text not null default 'open' check (status in ('open','won','lost')),
  lost_reason         text,
  tags                text[] not null default '{}',
  custom_fields       jsonb not null default '{}'::jsonb,
  closed_at           timestamptz,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now()
);
create index crm_deals_ws_idx     on crm_deals (workspace_id, status);
create index crm_deals_stage_idx  on crm_deals (pipeline_id, stage_id);
create index crm_deals_contact_idx on crm_deals (contact_id);

-- ================= payments & crypto skeletons =================
create table payment_gateways (
  id            uuid primary key default gen_random_uuid(),
  workspace_id  uuid not null references workspaces(id) on delete cascade,
  provider      text not null check (provider in ('zarinpal','idpay','nowpayments','wallet_connect')),
  name          text not null,
  mode          text not null default 'sandbox' check (mode in ('sandbox','live')),
  config        jsonb not null default '{}'::jsonb,
  credential_id uuid references credentials(id) on delete restrict,
  is_enabled    boolean not null default true,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);

create table payment_logs (
  id              uuid primary key default gen_random_uuid(),
  workspace_id    uuid not null references workspaces(id) on delete cascade,
  gateway_id      uuid references payment_gateways(id) on delete set null,
  deal_id         uuid references crm_deals(id) on delete set null,
  kind            text not null check (kind in ('fiat','crypto')),
  direction       text not null check (direction in ('inbound','outbound')),
  amount_minor    bigint not null,
  currency        char(3) not null,
  status          text not null default 'pending'
                    check (status in ('pending','verified','failed','refunded','expired')),
  provider_ref    text,
  tx_hash         text,
  wallet_address  text,
  idempotency_key text,
  metadata        jsonb not null default '{}'::jsonb,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);
create unique index payment_logs_idem_uniq on payment_logs (workspace_id, idempotency_key)
  where idempotency_key is not null;
create index payment_logs_ws_idx on payment_logs (workspace_id, created_at desc);
create index payment_logs_ref_idx on payment_logs (provider_ref) where provider_ref is not null;

create table crypto_wallets (
  id            uuid primary key default gen_random_uuid(),
  workspace_id  uuid not null references workspaces(id) on delete cascade,
  chain         text not null,
  address       text not null,
  label         text,
  credential_id uuid references credentials(id) on delete set null,
  created_at    timestamptz not null default now(),
  unique (workspace_id, chain, address)
);

-- ================= audit =================
create table audit_logs (
  id           uuid primary key default gen_random_uuid(),
  workspace_id uuid references workspaces(id) on delete cascade,
  actor_id     uuid references users(id) on delete set null,
  action       text not null,
  target_type  text,
  target_id    text,
  ip           inet,
  metadata     jsonb not null default '{}'::jsonb,
  created_at   timestamptz not null default now()
);
create index audit_logs_ws_idx on audit_logs (workspace_id, created_at desc);

-- Tenant-scoped FK hardening for direct DB clients (defense in depth; the API
-- additionally scopes every query by workspace_id):
alter table payment_gateways add constraint payment_gateways_cred_ws_fk
  foreign key (credential_id, workspace_id) references credentials (id, workspace_id);
alter table crypto_wallets add constraint crypto_wallets_cred_ws_fk
  foreign key (credential_id, workspace_id) references credentials (id, workspace_id);

-- ================= Supabase hardening =================
-- Supabase exposes every `public` table through its auto-generated REST API.
-- RLS with zero policies closes that door (default deny). The app connects as
-- the table owner and is unaffected. On plain Postgres the anon/authenticated
-- roles do not exist and the revoke is skipped.
do $$
declare
  t       text;
  exposed boolean := exists (select 1 from pg_roles where rolname in ('anon', 'authenticated'));
begin
  foreach t in array array[
    'users','workspaces','workspace_members','sessions','credentials',
    'workflows','nodes','executions','execution_steps','webhook_events',
    'jobs','rate_limits',
    'crm_contacts','crm_pipelines','crm_stages','crm_deals',
    'payment_gateways','payment_logs','crypto_wallets','audit_logs'
  ] loop
    execute format('alter table public.%I enable row level security', t);
    if exposed then
      execute format('revoke all on public.%I from anon, authenticated', t);
    end if;
  end loop;
end $$;
