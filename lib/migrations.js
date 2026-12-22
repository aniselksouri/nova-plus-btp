"use strict";

// Migrations SQL versionnées. Ne jamais modifier une migration déjà déployée :
// en ajouter une nouvelle à la fin. Aucun nom de schéma n'est écrit en dur, pour pouvoir
// rejouer le schéma dans un schéma temporaire lors des tests de restauration.

const MIGRATIONS = [
  {
    id: "001_socle",
    sql: `
CREATE TABLE IF NOT EXISTS meta (
  key text PRIMARY KEY,
  value jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text NOT NULL UNIQUE,
  display_name text NOT NULL,
  role text NOT NULL CHECK (role IN ('admin', 'direction_commerciale', 'commercial', 'secretariat')),
  commission_rate numeric(5, 2),
  active boolean NOT NULL DEFAULT true,
  password_hash text NOT NULL,
  must_change_password boolean NOT NULL DEFAULT true,
  totp_secret text,
  totp_enabled boolean NOT NULL DEFAULT false,
  totp_pending_secret text,
  totp_last_step bigint,
  failed_attempts integer NOT NULL DEFAULT 0,
  locked_until timestamptz,
  last_login_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS sessions (
  id text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  mfa_verified boolean NOT NULL DEFAULT false,
  mfa_failures integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  ip text,
  user_agent text
);
CREATE INDEX IF NOT EXISTS sessions_user_idx ON sessions (user_id);

CREATE TABLE IF NOT EXISTS audit_log (
  id bigserial PRIMARY KEY,
  at timestamptz NOT NULL DEFAULT now(),
  user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  user_label text,
  action text NOT NULL,
  entity text,
  entity_id text,
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  ip text
);
CREATE INDEX IF NOT EXISTS audit_log_at_idx ON audit_log (at DESC);

-- Données de l'application actuelle (chantiers, lots, factures...) : un document versionné.
-- Les modules Nova+ 2.0 (devis, bibliothèque, ST...) auront leurs propres tables.
CREATE TABLE IF NOT EXISTS app_state (
  id smallint PRIMARY KEY CHECK (id = 1),
  version integer NOT NULL,
  data jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by uuid REFERENCES users(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS app_state_history (
  id bigserial PRIMARY KEY,
  version integer NOT NULL,
  data jsonb NOT NULL,
  projects_count integer NOT NULL DEFAULT 0,
  size_bytes integer NOT NULL DEFAULT 0,
  source text NOT NULL DEFAULT 'save',
  saved_at timestamptz NOT NULL DEFAULT now(),
  saved_by uuid REFERENCES users(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS app_state_history_saved_idx ON app_state_history (saved_at DESC);

-- Enregistrements refusés (conflit entre deux postes, suppression massive) : jamais perdus.
CREATE TABLE IF NOT EXISTS state_rejections (
  id bigserial PRIMARY KEY,
  reason text NOT NULL,
  base_version integer,
  current_version integer,
  data jsonb NOT NULL,
  rejected_at timestamptz NOT NULL DEFAULT now(),
  user_id uuid REFERENCES users(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS files (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  storage_key text NOT NULL UNIQUE,
  original_name text NOT NULL,
  mime_type text NOT NULL,
  size_bytes bigint NOT NULL,
  sha256 text NOT NULL,
  uploaded_at timestamptz NOT NULL DEFAULT now(),
  uploaded_by uuid REFERENCES users(id) ON DELETE SET NULL,
  source text NOT NULL DEFAULT 'upload'
);
`,
  },
  {
    id: "002_produit_btp",
    sql: `
-- Rôles standards d'une entreprise du BTP (Nova+ est commercialisé à plusieurs entreprises).
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check;
ALTER TABLE users ADD CONSTRAINT users_role_check
  CHECK (role IN ('admin', 'direction_commerciale', 'commercial', 'conducteur_travaux', 'secretariat', 'comptabilite'));

-- Profil de l'entreprise utilisatrice : identité, mentions légales, réglages par défaut.
CREATE TABLE IF NOT EXISTS company_settings (
  id smallint PRIMARY KEY CHECK (id = 1),
  data jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by uuid REFERENCES users(id) ON DELETE SET NULL
);
`,
  },
  {
    id: "003_devis_v1",
    sql: `
-- Compteurs de numérotation (devis par année, bons de commande...).
CREATE TABLE IF NOT EXISTS sequences (
  key text PRIMARY KEY,
  value integer NOT NULL DEFAULT 0
);

-- ---------- Bibliothèque d'ouvrages ----------
CREATE TABLE IF NOT EXISTS library_lots (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code text NOT NULL UNIQUE,
  name text NOT NULL,
  position integer NOT NULL DEFAULT 0,
  labor_margin numeric(5, 2),
  supply_margin numeric(5, 2),
  archived boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS library_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code text NOT NULL UNIQUE,
  lot_id uuid NOT NULL REFERENCES library_lots(id),
  label text NOT NULL,
  description text NOT NULL DEFAULT '',
  unit text NOT NULL DEFAULT 'u',
  labor_cost numeric(12, 2),
  labor_margin numeric(5, 2),
  supplier text NOT NULL DEFAULT '',
  supplier_ref text NOT NULL DEFAULT '',
  supply_public_price numeric(12, 2),
  supply_pro_price numeric(12, 2),
  supply_margin numeric(5, 2),
  vat_rate numeric(4, 2),
  archived boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS library_items_lot_idx ON library_items (lot_id);

-- ---------- Sous-traitants, documents, grilles de prix ----------
CREATE TABLE IF NOT EXISTS subcontractors (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  legacy_id text UNIQUE,
  name text NOT NULL,
  siret text NOT NULL DEFAULT '',
  address text NOT NULL DEFAULT '',
  lots text[] NOT NULL DEFAULT '{}',
  contact_name text NOT NULL DEFAULT '',
  phone text NOT NULL DEFAULT '',
  email text NOT NULL DEFAULT '',
  notes text NOT NULL DEFAULT '',
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS subcontractor_documents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  subcontractor_id uuid NOT NULL REFERENCES subcontractors(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('decennale', 'kbis', 'urssaf', 'rc_pro', 'autre')),
  label text NOT NULL DEFAULT '',
  file_key text,
  expires_on date,
  uploaded_at timestamptz NOT NULL DEFAULT now(),
  uploaded_by uuid REFERENCES users(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS subcontractor_documents_st_idx ON subcontractor_documents (subcontractor_id);

CREATE TABLE IF NOT EXISTS price_grids (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  subcontractor_id uuid NOT NULL REFERENCES subcontractors(id),
  version integer NOT NULL DEFAULT 1,
  starts_on date NOT NULL,
  ends_on date NOT NULL,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'sent', 'signed', 'replaced')),
  sent_at timestamptz,
  signed_at timestamptz,
  signed_file_key text,
  notes text NOT NULL DEFAULT '',
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (ends_on >= starts_on)
);
CREATE INDEX IF NOT EXISTS price_grids_st_idx ON price_grids (subcontractor_id);

CREATE TABLE IF NOT EXISTS price_grid_lines (
  grid_id uuid NOT NULL REFERENCES price_grids(id) ON DELETE CASCADE,
  item_id uuid NOT NULL REFERENCES library_items(id),
  labor_price numeric(12, 2) NOT NULL,
  supply_included boolean NOT NULL DEFAULT false,
  supply_price numeric(12, 2),
  PRIMARY KEY (grid_id, item_id)
);

-- ---------- Dossiers clients, devis, avenants ----------
CREATE TABLE IF NOT EXISTS dossiers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_name text NOT NULL,
  client_email text NOT NULL DEFAULT '',
  client_phone text NOT NULL DEFAULT '',
  client_address text NOT NULL DEFAULT '',
  site_address text NOT NULL DEFAULT '',
  -- Contrat conclu hors établissement (chez le client) : rétractation 14 jours.
  off_premises boolean NOT NULL DEFAULT false,
  commercial_id uuid REFERENCES users(id) ON DELETE SET NULL,
  project_id text,
  notes text NOT NULL DEFAULT '',
  archived boolean NOT NULL DEFAULT false,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS quotes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  dossier_id uuid NOT NULL REFERENCES dossiers(id),
  number text NOT NULL,
  amendment_no integer NOT NULL DEFAULT 0,
  version integer NOT NULL DEFAULT 1,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'sent', 'signed', 'refused', 'superseded')),
  title text NOT NULL DEFAULT '',
  commercial_id uuid REFERENCES users(id) ON DELETE SET NULL,
  commission_rate numeric(5, 2),
  schedule jsonb NOT NULL,
  schedule_mode text NOT NULL DEFAULT 'separate' CHECK (schedule_mode IN ('separate', 'merge')),
  valid_days integer NOT NULL DEFAULT 30,
  work_start_on date,
  notes text NOT NULL DEFAULT '',
  totals jsonb,
  sent_at timestamptz,
  signed_at timestamptz,
  refused_at timestamptz,
  refusal_reason text,
  signature jsonb,
  signed_file_key text,
  early_start_requested boolean NOT NULL DEFAULT false,
  withdrawal_until date,
  forced_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (number, amendment_no, version)
);
CREATE INDEX IF NOT EXISTS quotes_dossier_idx ON quotes (dossier_id);
CREATE UNIQUE INDEX IF NOT EXISTS quotes_one_signed_idx ON quotes (number, amendment_no) WHERE status = 'signed';

CREATE TABLE IF NOT EXISTS quote_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  quote_id uuid NOT NULL REFERENCES quotes(id) ON DELETE CASCADE,
  position integer NOT NULL,
  item_id uuid REFERENCES library_items(id) ON DELETE SET NULL,
  code text NOT NULL DEFAULT '',
  lot_name text NOT NULL DEFAULT 'Divers',
  label text NOT NULL,
  description text NOT NULL DEFAULT '',
  unit text NOT NULL DEFAULT 'u',
  quantity numeric(12, 3) NOT NULL DEFAULT 1,
  mode text NOT NULL DEFAULT 'both' CHECK (mode IN ('both', 'labor', 'supply')),
  subcontractor_id uuid REFERENCES subcontractors(id) ON DELETE SET NULL,
  st_scope text NOT NULL DEFAULT 'labor' CHECK (st_scope IN ('none', 'labor', 'supply', 'both')),
  grid_id uuid REFERENCES price_grids(id) ON DELETE SET NULL,
  grid_labor_cost numeric(12, 2),
  grid_ends_on date,
  labor_cost numeric(12, 2),
  labor_cost_source text NOT NULL DEFAULT 'grid' CHECK (labor_cost_source IN ('grid', 'manual')),
  labor_margin numeric(5, 2),
  labor_price_override numeric(12, 2),
  supply_pro_cost numeric(12, 2),
  supply_public_price numeric(12, 2),
  supply_pricing text NOT NULL DEFAULT 'auto' CHECK (supply_pricing IN ('auto', 'public', 'margin')),
  supply_margin numeric(5, 2),
  supply_price_override numeric(12, 2),
  supplier text NOT NULL DEFAULT '',
  vat_rate numeric(4, 2) NOT NULL DEFAULT 20,
  exception_reason text NOT NULL DEFAULT '',
  forced boolean NOT NULL DEFAULT false
);
CREATE INDEX IF NOT EXISTS quote_lines_quote_idx ON quote_lines (quote_id, position);

-- ---------- Bons de commande sous-traitants ----------
CREATE TABLE IF NOT EXISTS purchase_orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  quote_id uuid NOT NULL REFERENCES quotes(id),
  subcontractor_id uuid NOT NULL REFERENCES subcontractors(id),
  number text NOT NULL UNIQUE,
  lines jsonb NOT NULL,
  schedule jsonb NOT NULL,
  total numeric(12, 2) NOT NULL,
  status text NOT NULL DEFAULT 'ready' CHECK (status IN ('ready', 'blocked', 'sent', 'signed', 'cancelled')),
  blocked_reason text,
  sent_at timestamptz,
  signed_at timestamptz,
  signed_file_key text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (quote_id, subcontractor_id)
);

-- ---------- Envois et signatures (historique par document) ----------
CREATE TABLE IF NOT EXISTS signature_events (
  id bigserial PRIMARY KEY,
  document_type text NOT NULL CHECK (document_type IN ('quote', 'grid', 'purchase_order', 'reception')),
  document_id uuid NOT NULL,
  event text NOT NULL CHECK (event IN ('generated', 'sent', 'opened', 'signed', 'refused', 'reminder', 'uploaded')),
  recipient text,
  method text,
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  document_sha256 text,
  at timestamptz NOT NULL DEFAULT now(),
  user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  ip text
);
CREATE INDEX IF NOT EXISTS signature_events_doc_idx ON signature_events (document_type, document_id, at);

-- ---------- PV de réception (déclenche le solde) ----------
CREATE TABLE IF NOT EXISTS receptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  dossier_id uuid NOT NULL REFERENCES dossiers(id),
  received_on date NOT NULL,
  reserves jsonb NOT NULL DEFAULT '[]'::jsonb,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'signed')),
  signature jsonb,
  signed_file_key text,
  signed_at timestamptz,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
`,
  },
  {
    id: "004_crm_v2",
    sql: `
-- Réglages du CRM (tour de rôle, délais de relance par colonne, motifs de perte, bénéfice visé).
CREATE TABLE IF NOT EXISTS crm_settings (
  key text PRIMARY KEY,
  value jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- ---------- Leads (module 5) ----------
CREATE TABLE IF NOT EXISTS leads (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source text NOT NULL CHECK (source IN ('meta', 'google', 'website', 'phone', 'manual', 'other')),
  external_id text,
  campaign text,
  campaign_id text,
  ad_name text,
  form_name text,
  utm jsonb NOT NULL DEFAULT '{}'::jsonb,
  name text NOT NULL DEFAULT '',
  phone text,
  email text,
  postal_code text,
  city text,
  address text,
  need text,
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  stage text NOT NULL DEFAULT 'new' CHECK (stage IN ('new', 'contacted', 'visit', 'quote_sent', 'negotiation', 'won', 'lost')),
  lost_reason text,
  commercial_id uuid REFERENCES users(id) ON DELETE SET NULL,
  assigned_at timestamptz,
  dossier_id uuid REFERENCES dossiers(id) ON DELETE SET NULL,
  duplicate_of uuid,
  is_test boolean NOT NULL DEFAULT false,
  incomplete boolean NOT NULL DEFAULT false,
  stage_changed_at timestamptz NOT NULL DEFAULT now(),
  received_at timestamptz NOT NULL DEFAULT now(),
  won_at timestamptz,
  lost_at timestamptz,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (source, external_id)
);
CREATE INDEX IF NOT EXISTS leads_stage_idx ON leads (stage, stage_changed_at);
CREATE INDEX IF NOT EXISTS leads_commercial_idx ON leads (commercial_id, received_at);
CREATE INDEX IF NOT EXISTS leads_dossier_idx ON leads (dossier_id);
CREATE INDEX IF NOT EXISTS leads_phone_idx ON leads (phone);
CREATE INDEX IF NOT EXISTS leads_email_idx ON leads (lower(email));

-- Historique : appels, visites, notes, changements de colonne, devis liés.
CREATE TABLE IF NOT EXISTS lead_events (
  id bigserial PRIMARY KEY,
  lead_id uuid NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('created', 'stage', 'assigned', 'call', 'visit', 'note', 'email', 'quote', 'task', 'duplicate', 'update')),
  body text NOT NULL DEFAULT '',
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  at timestamptz NOT NULL DEFAULT now(),
  user_id uuid REFERENCES users(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS lead_events_lead_idx ON lead_events (lead_id, at);

-- Tâches et rappels (relances).
CREATE TABLE IF NOT EXISTS lead_tasks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  lead_id uuid NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
  title text NOT NULL,
  due_at timestamptz NOT NULL,
  done_at timestamptz,
  assigned_to uuid REFERENCES users(id) ON DELETE SET NULL,
  auto boolean NOT NULL DEFAULT false,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS lead_tasks_due_idx ON lead_tasks (done_at, due_at);

-- ---------- Point mort et objectifs ----------
CREATE TABLE IF NOT EXISTS fixed_costs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  category text NOT NULL,
  label text NOT NULL,
  monthly_amount numeric(12, 2) NOT NULL CHECK (monthly_amount >= 0),
  active boolean NOT NULL DEFAULT true,
  notes text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Objectif de CA signé HT : par commercial (user_id) ou équipe (user_id NULL), mensuel (AAAA-MM) ou annuel (AAAA).
CREATE TABLE IF NOT EXISTS sales_objectives (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid REFERENCES users(id) ON DELETE CASCADE,
  period text NOT NULL CHECK (period ~ '^[0-9]{4}(-[0-9]{2})?$'),
  amount numeric(12, 2) NOT NULL CHECK (amount >= 0),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS sales_objectives_unique ON sales_objectives (COALESCE(user_id, '00000000-0000-0000-0000-000000000000'::uuid), period);

-- Paliers de motivation (primes) paramétrés par la direction.
CREATE TABLE IF NOT EXISTS bonus_tiers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  label text NOT NULL,
  period_kind text NOT NULL DEFAULT 'month' CHECK (period_kind IN ('month', 'year')),
  threshold numeric(12, 2) NOT NULL CHECK (threshold >= 0),
  reward text NOT NULL DEFAULT '',
  position integer NOT NULL DEFAULT 0,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);
`,
  },
  {
    id: "005_tournages",
    sql: `
-- Suivi des tournages Pixtyse × HSM (web app à lien secret). Un document JSON par chantier suivi.
CREATE TABLE IF NOT EXISTS tournages (
  id text PRIMARY KEY,
  data jsonb NOT NULL,
  version integer NOT NULL DEFAULT 1,
  deleted boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
`,
  },
  {
    id: "006_phase1_menu_unique",
    sql: `
-- Corbeille des chantiers : tout chantier retiré des données y est copié, restaurable par l'administrateur.
CREATE TABLE IF NOT EXISTS project_trash (
  id bigserial PRIMARY KEY,
  project_id text NOT NULL,
  name text NOT NULL DEFAULT '',
  data jsonb NOT NULL,
  removed_version integer,
  removed_at timestamptz NOT NULL DEFAULT now(),
  removed_by uuid REFERENCES users(id) ON DELETE SET NULL,
  restored_at timestamptz,
  restored_by uuid REFERENCES users(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS project_trash_project_idx ON project_trash (project_id);

-- Bibliothèque : ouvrages à vérifier (doublons, unités douteuses) et historique des prix.
ALTER TABLE library_items ADD COLUMN IF NOT EXISTS to_review boolean NOT NULL DEFAULT false;
ALTER TABLE library_items ADD COLUMN IF NOT EXISTS review_note text NOT NULL DEFAULT '';
CREATE TABLE IF NOT EXISTS library_price_history (
  id bigserial PRIMARY KEY,
  item_id uuid NOT NULL REFERENCES library_items(id) ON DELETE CASCADE,
  field text NOT NULL,
  old_value numeric(12, 2),
  new_value numeric(12, 2),
  source text NOT NULL DEFAULT 'saisie',
  changed_at timestamptz NOT NULL DEFAULT now(),
  changed_by uuid REFERENCES users(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS library_price_history_item_idx ON library_price_history (item_id, changed_at DESC);
`,
  },
  {
    id: "007_phase2_marge_budget",
    sql: `
-- Plancher de marge : sous la marge nette minimum, le devis ne part qu'après validation du patron.
ALTER TABLE quotes ADD COLUMN IF NOT EXISTS margin_approval jsonb;
`,
  },
  {
    id: "008_phase2_attribution_st",
    sql: `
-- Attribution d'un ou plusieurs lots d'un devis signé à un sous-traitant au prix convenu
-- (cahier des charges § 6) : l'assistante prépare, le patron valide, la validation crée le bon de commande.
CREATE TABLE IF NOT EXISTS st_assignments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  quote_id uuid NOT NULL REFERENCES quotes(id),
  subcontractor_id uuid NOT NULL REFERENCES subcontractors(id),
  lots jsonb NOT NULL,
  scope text NOT NULL CHECK (scope IN ('labor', 'both')),
  price numeric(12, 2) NOT NULL,
  budget numeric(12, 2),
  reason text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'validated', 'refused', 'cancelled')),
  purchase_order_id uuid REFERENCES purchase_orders(id),
  prepared_by uuid REFERENCES users(id),
  prepared_at timestamptz NOT NULL DEFAULT now(),
  decided_by uuid REFERENCES users(id),
  decided_at timestamptz,
  decision_note text NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS st_assignments_quote_idx ON st_assignments (quote_id);

-- Plusieurs bons de commande possibles pour un même ST sur un devis (un par attribution) ;
-- les bons créés automatiquement à la signature restent uniques par ST (hors annulés).
ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS assignment_id uuid;
ALTER TABLE purchase_orders DROP CONSTRAINT IF EXISTS purchase_orders_quote_id_subcontractor_id_key;
CREATE UNIQUE INDEX IF NOT EXISTS purchase_orders_auto_unique ON purchase_orders (quote_id, subcontractor_id) WHERE assignment_id IS NULL AND status <> 'cancelled';
`,
  },
  {
    id: "009_phase2_mentions_devis",
    sql: `
-- Mentions obligatoires du devis (cahier des charges § 5) : délai d'exécution imprimé sur le PDF.
ALTER TABLE quotes ADD COLUMN IF NOT EXISTS execution_delay text NOT NULL DEFAULT '';
`,
  },
  {
    id: "010_phase3_contrats_st",
    sql: `
-- Contrats de sous-traitance automatiques (cahier des charges § 7) : fiche A à E remplie par Nova+.
ALTER TABLE subcontractors ADD COLUMN IF NOT EXISTS legal_form text NOT NULL DEFAULT '';
ALTER TABLE subcontractors ADD COLUMN IF NOT EXISTS representative text NOT NULL DEFAULT '';
ALTER TABLE subcontractor_documents ADD COLUMN IF NOT EXISTS insurer text NOT NULL DEFAULT '';
ALTER TABLE subcontractor_documents ADD COLUMN IF NOT EXISTS policy_number text NOT NULL DEFAULT '';
ALTER TABLE subcontractor_documents ADD COLUMN IF NOT EXISTS issued_on date;

CREATE TABLE IF NOT EXISTS st_contracts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  number text NOT NULL UNIQUE,
  quote_id uuid NOT NULL REFERENCES quotes(id),
  assignment_id uuid REFERENCES st_assignments(id),
  purchase_order_id uuid REFERENCES purchase_orders(id),
  subcontractor_id uuid NOT NULL REFERENCES subcontractors(id),
  price numeric(12, 2) NOT NULL,
  starts_on date,
  ends_on date,
  fiche jsonb,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'sent', 'signed', 'cancelled')),
  sent_at timestamptz,
  signed_at timestamptz,
  signed_file_key text,
  client_accepted_at timestamptz,
  client_acceptance_file_key text,
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS st_contracts_quote_idx ON st_contracts (quote_id);
CREATE INDEX IF NOT EXISTS st_contracts_st_idx ON st_contracts (subcontractor_id);
`,
  },
  {
    id: "011_phase3_conformite_pv",
    sql: `
-- Conformité ST (cahier des charges § 10) : un document retiré est archivé, jamais effacé.
ALTER TABLE subcontractor_documents ADD COLUMN IF NOT EXISTS archived_at timestamptz;
ALTER TABLE subcontractor_documents ADD COLUMN IF NOT EXISTS archived_by uuid REFERENCES users(id) ON DELETE SET NULL;

-- PV de fin de chantier du sous-traitant (annexe 2 du contrat) : sans réserve, ou réserves levées,
-- il débloque le solde de 10 %.
ALTER TABLE st_contracts ADD COLUMN IF NOT EXISTS completion jsonb;
ALTER TABLE st_contracts ADD COLUMN IF NOT EXISTS completion_status text NOT NULL DEFAULT 'none' CHECK (completion_status IN ('none', 'reserves', 'clear'));
ALTER TABLE st_contracts ADD COLUMN IF NOT EXISTS balance_unlocked_at timestamptz;
`,
  },
  {
    id: "012_phase4_paiements",
    sql: `
-- Paiements et trésorerie (cahier des charges § 8) : registre des encaissements client, factures et
-- paiements ST, factures matériaux et commissions versées. Saisi à la main en attendant iPaidThat (§ 9).
-- Rien ne s'efface : une saisie erronée est annulée (cancelled_at + motif) et reste dans l'historique.
CREATE TABLE IF NOT EXISTS payments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind text NOT NULL CHECK (kind IN ('client', 'st', 'supplier', 'commission')),
  dossier_id uuid NOT NULL REFERENCES dossiers(id),
  quote_id uuid REFERENCES quotes(id),
  contract_id uuid REFERENCES st_contracts(id),
  commercial_id uuid REFERENCES users(id) ON DELETE SET NULL,
  step_key text,
  label text NOT NULL DEFAULT '',
  lot_name text NOT NULL DEFAULT '',
  supplier text NOT NULL DEFAULT '',
  amount numeric(12, 2) NOT NULL,
  vat_rate numeric(5, 2) NOT NULL DEFAULT 0,
  invoice_ref text NOT NULL DEFAULT '',
  invoice_on date,
  due_on date,
  invoice_file_key text,
  paid_on date,
  paid_by uuid REFERENCES users(id) ON DELETE SET NULL,
  cancelled_at timestamptz,
  cancelled_by uuid REFERENCES users(id) ON DELETE SET NULL,
  cancel_reason text,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS payments_dossier_idx ON payments (dossier_id);
CREATE INDEX IF NOT EXISTS payments_contract_idx ON payments (contract_id);
CREATE UNIQUE INDEX IF NOT EXISTS payments_client_step ON payments (dossier_id, step_key) WHERE kind = 'client' AND cancelled_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS payments_st_step ON payments (contract_id, step_key) WHERE kind = 'st' AND cancelled_at IS NULL;
`,
  },
  {
    id: "013_signature_envois_avenants",
    sql: `
-- Journal des e-mails et SMS (Brevo) : rien ne part sans laisser de trace.
CREATE TABLE IF NOT EXISTS outbound_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  channel text NOT NULL CHECK (channel IN ('email', 'sms')),
  recipient text NOT NULL,
  recipient_name text NOT NULL DEFAULT '',
  subject text NOT NULL DEFAULT '',
  body text NOT NULL DEFAULT '',
  category text NOT NULL DEFAULT '',
  entity text,
  entity_id uuid,
  status text NOT NULL CHECK (status IN ('sent', 'simulated', 'failed')),
  provider_id text,
  error text,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS outbound_messages_at_idx ON outbound_messages (created_at DESC);
CREATE INDEX IF NOT EXISTS outbound_messages_entity_idx ON outbound_messages (entity_id);

-- Signature électronique à distance (signature simple, eIDAS art. 25 ; Code civil art. 1366-1367).
-- Le lien n'est jamais stocké en clair (empreinte seulement) ; le code reçu par SMS non plus.
CREATE TABLE IF NOT EXISTS signature_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  token_hash text NOT NULL UNIQUE,
  document_type text NOT NULL CHECK (document_type IN ('quote', 'st_contract', 'st_acceptance')),
  document_id uuid NOT NULL,
  signer_role text NOT NULL CHECK (signer_role IN ('client', 'subcontractor')),
  signer_name text NOT NULL,
  signer_email text NOT NULL DEFAULT '',
  signer_phone text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'signed', 'cancelled', 'expired', 'locked')),
  document_sha256 text NOT NULL,
  document_file_key text NOT NULL,
  document_version text NOT NULL DEFAULT '',
  otp_hash text,
  otp_channel text,
  otp_expires_at timestamptz,
  otp_sent_at timestamptz,
  otp_attempts integer NOT NULL DEFAULT 0,
  otp_sends integer NOT NULL DEFAULT 0,
  viewed_at timestamptz,
  signed_at timestamptz,
  signature_image_key text,
  signed_file_key text,
  evidence jsonb NOT NULL DEFAULT '{}'::jsonb,
  expires_at timestamptz NOT NULL,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  cancelled_at timestamptz,
  cancelled_by uuid REFERENCES users(id) ON DELETE SET NULL,
  cancel_reason text
);
CREATE INDEX IF NOT EXISTS signature_requests_doc_idx ON signature_requests (document_type, document_id);

-- Relances automatiques : une relance par étape (J+3, J+10, J+20…), jamais deux fois.
CREATE TABLE IF NOT EXISTS reminders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind text NOT NULL,
  ref text NOT NULL,
  stage text NOT NULL,
  recipient text NOT NULL DEFAULT '',
  message_id uuid REFERENCES outbound_messages(id) ON DELETE SET NULL,
  sent_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (kind, ref, stage)
);
CREATE TABLE IF NOT EXISTS job_runs (
  job text NOT NULL,
  run_on date NOT NULL,
  started_at timestamptz NOT NULL DEFAULT now(),
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (job, run_on)
);

-- Contrats ST : signatures électroniques (ST puis entreprise) et avenants rattachés au contrat initial.
ALTER TABLE st_contracts ADD COLUMN IF NOT EXISTS st_signature jsonb;
ALTER TABLE st_contracts ADD COLUMN IF NOT EXISTS company_signature jsonb;
ALTER TABLE st_contracts ADD COLUMN IF NOT EXISTS parent_contract_id uuid REFERENCES st_contracts(id);
ALTER TABLE st_assignments ADD COLUMN IF NOT EXISTS parent_contract_id uuid REFERENCES st_contracts(id);
`,
  },
  {
    // Nova Prod (lot 1) : avancement et photos saisis sur le terrain. Tables à part du suivi chantier
    // (app_state) : le téléphone du chargé de projet n'écrit jamais dans le gros fichier du bureau,
    // donc aucun conflit d'enregistrement. Historique complet, rien ne s'efface.
    id: "014_terrain_avancement_photos",
    sql: `
CREATE TABLE IF NOT EXISTS site_photos (
  id bigserial PRIMARY KEY,
  project_id text NOT NULL,
  lot_id text,
  lot_name text,
  file_key text NOT NULL,
  caption text,
  kind text NOT NULL DEFAULT 'photo' CHECK (kind IN ('photo', 'progress')),
  internal boolean NOT NULL DEFAULT false,
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS site_photos_project_idx ON site_photos (project_id, id DESC);

CREATE TABLE IF NOT EXISTS site_progress (
  id bigserial PRIMARY KEY,
  project_id text NOT NULL,
  lot_id text NOT NULL,
  lot_name text NOT NULL,
  percent smallint NOT NULL CHECK (percent IN (0, 25, 50, 75, 100)),
  previous_percent numeric(5, 2),
  photo_id bigint NOT NULL REFERENCES site_photos(id),
  note text,
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS site_progress_lot_idx ON site_progress (project_id, lot_id, id DESC);
`,
  },
  {
    // Nova Prod (lot 1) : planning des lots et des sous-traitants. Une ligne par lot, mise à jour sur place ;
    // chaque changement de dates est gardé dans l'historique. Toujours hors du suivi du bureau (app_state).
    id: "015_terrain_planning",
    sql: `
CREATE TABLE IF NOT EXISTS site_schedule (
  id bigserial PRIMARY KEY,
  project_id text NOT NULL,
  lot_id text NOT NULL,
  lot_name text NOT NULL,
  quote_id uuid,
  starts_on date NOT NULL,
  ends_on date NOT NULL,
  status text NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed', 'confirmed')),
  confirmed_by uuid REFERENCES users(id),
  confirmed_at timestamptz,
  updated_by uuid REFERENCES users(id),
  updated_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (project_id, lot_id),
  CHECK (ends_on >= starts_on)
);
CREATE INDEX IF NOT EXISTS site_schedule_dates_idx ON site_schedule (starts_on, ends_on);

CREATE TABLE IF NOT EXISTS site_schedule_history (
  id bigserial PRIMARY KEY,
  project_id text NOT NULL,
  lot_id text NOT NULL,
  lot_name text NOT NULL,
  starts_on date,
  ends_on date,
  previous_starts_on date,
  previous_ends_on date,
  status text NOT NULL,
  reason text,
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS site_schedule_history_lot_idx ON site_schedule_history (project_id, lot_id, id DESC);
`,
  },
  {
    // Nova Prod : compte rendu de visite (socle Archireport). Une visite = des observations attribuées
    // à un lot (donc à son ST), avec une photo de la galerie, éventuellement annotée. La photo d'origine
    // n'est jamais modifiée : l'annotation est un fichier à part. Une observation retirée d'un brouillon
    // est marquée, jamais effacée ; une visite clôturée (PDF produit) est figée.
    id: "016_terrain_visites",
    sql: `
CREATE TABLE IF NOT EXISTS site_visits (
  id bigserial PRIMARY KEY,
  project_id text NOT NULL,
  visited_on date NOT NULL,
  attendees text,
  summary text,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'closed')),
  pdf_key text,
  closed_by uuid REFERENCES users(id),
  closed_at timestamptz,
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS site_visits_project_idx ON site_visits (project_id, id DESC);

CREATE TABLE IF NOT EXISTS site_visit_items (
  id bigserial PRIMARY KEY,
  visit_id bigint NOT NULL REFERENCES site_visits(id),
  lot_id text,
  lot_name text,
  observation text NOT NULL,
  level text NOT NULL DEFAULT 'info' CHECK (level IN ('info', 'todo', 'urgent')),
  photo_id bigint REFERENCES site_photos(id),
  annotated_key text,
  annotations jsonb,
  removed_at timestamptz,
  removed_by uuid REFERENCES users(id),
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS site_visit_items_visit_idx ON site_visit_items (visit_id, id);
`,
  },
  {
    // Nova Prod : un seul fil de messages par chantier. Chaque message a son audience, choisie à l'envoi :
    // « client » (le client et l'entreprise), « team » (l'entreprise et les ST), « internal » (l'entreprise seule).
    // Un message peut porter une photo de la galerie, répondre à un autre message, ou devenir une tâche « à faire ».
    // Aucun message ne s'efface. Lecture : dernier message vu par personne et par chantier.
    id: "017_terrain_messages",
    sql: `
CREATE TABLE IF NOT EXISTS site_messages (
  id bigserial PRIMARY KEY,
  project_id text NOT NULL,
  audience text NOT NULL CHECK (audience IN ('client', 'team', 'internal')),
  body text NOT NULL,
  photo_id bigint REFERENCES site_photos(id),
  reply_to bigint REFERENCES site_messages(id),
  is_task boolean NOT NULL DEFAULT false,
  task_done_at timestamptz,
  task_done_by uuid REFERENCES users(id),
  author_id uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS site_messages_project_idx ON site_messages (project_id, id);

CREATE TABLE IF NOT EXISTS site_message_reads (
  project_id text NOT NULL,
  user_id uuid NOT NULL REFERENCES users(id),
  last_seen_id bigint NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, user_id)
);
`,
  },
  {
    // Nova Prod : accès des sous-traitants et du client par lien personnel (même mécanisme que la signature
    // à distance : jeton aléatoire, seule son empreinte est gardée). L'invité voit la fiche du chantier filtrée :
    // le ST ses lots, ses dates, le fil Équipe ; le client l'avancement, les photos visibles, le fil Client.
    // Un lien se révoque, il ne s'efface pas. L'avancement déclaré par un ST déclenche des factures et des
    // paiements : il arrive comme une déclaration que le chargé de projet valide, jamais directement.
    id: "018_terrain_liens",
    sql: `
CREATE TABLE IF NOT EXISTS site_guest_links (
  id bigserial PRIMARY KEY,
  token_hash text NOT NULL UNIQUE,
  project_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('st', 'client')),
  subcontractor_key text,
  name text NOT NULL,
  email text,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  revoked_by uuid REFERENCES users(id),
  revoke_reason text,
  last_seen_at timestamptz,
  last_message_id bigint NOT NULL DEFAULT 0,
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (kind = 'client' OR subcontractor_key IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS site_guest_links_project_idx ON site_guest_links (project_id, id DESC);

ALTER TABLE site_photos ADD COLUMN IF NOT EXISTS guest_link_id bigint REFERENCES site_guest_links(id);
ALTER TABLE site_messages ADD COLUMN IF NOT EXISTS guest_link_id bigint REFERENCES site_guest_links(id);
ALTER TABLE site_schedule ADD COLUMN IF NOT EXISTS confirmed_link_id bigint REFERENCES site_guest_links(id);
ALTER TABLE site_schedule_history ADD COLUMN IF NOT EXISTS guest_link_id bigint REFERENCES site_guest_links(id);

CREATE TABLE IF NOT EXISTS site_progress_claims (
  id bigserial PRIMARY KEY,
  project_id text NOT NULL,
  lot_id text NOT NULL,
  lot_name text NOT NULL,
  percent smallint NOT NULL CHECK (percent IN (0, 25, 50, 75, 100)),
  photo_id bigint NOT NULL REFERENCES site_photos(id),
  note text,
  guest_link_id bigint NOT NULL REFERENCES site_guest_links(id),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'rejected', 'replaced')),
  decided_by uuid REFERENCES users(id),
  decided_at timestamptz,
  decision_note text,
  progress_id bigint REFERENCES site_progress(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS site_progress_claims_project_idx ON site_progress_claims (project_id, status, id DESC);
`,
  },
  {
    // Nova Prod 2 — un seul parcours de réception (cahier Nova Prod) : le PV client signé sur place et,
    // pour chaque ST, l'extrait de ses réserves. Une réserve = un lot (donc son ST) + une photo + un délai.
    // Le ST déclare la levée par son lien (photo obligatoire), le chargé de projet la valide ou la refuse.
    // Rien ne s'efface : une réception en brouillon s'annule, une réserve retirée est seulement marquée,
    // chaque déclaration, refus et levée reste dans site_reserve_events.
    id: "019_terrain_reception",
    sql: `
CREATE TABLE IF NOT EXISTS site_receptions (
  id bigserial PRIMARY KEY,
  project_id text NOT NULL,
  received_on date NOT NULL,
  attendees text,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'signed', 'cancelled')),
  signer_name text,
  signature jsonb,
  pdf_key text,
  signed_at timestamptz,
  signed_by uuid REFERENCES users(id),
  cancelled_at timestamptz,
  cancelled_by uuid REFERENCES users(id),
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS site_receptions_active_idx ON site_receptions (project_id) WHERE status <> 'cancelled';

CREATE TABLE IF NOT EXISTS site_reserves (
  id bigserial PRIMARY KEY,
  reception_id bigint NOT NULL REFERENCES site_receptions(id),
  project_id text NOT NULL,
  lot_id text NOT NULL,
  lot_name text NOT NULL,
  subcontractor_key text,
  subcontractor_name text,
  description text NOT NULL,
  photo_id bigint NOT NULL REFERENCES site_photos(id),
  annotated_key text,
  annotations jsonb,
  due_on date NOT NULL,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'declared', 'lifted')),
  lifted_at timestamptz,
  removed_at timestamptz,
  removed_by uuid REFERENCES users(id),
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS site_reserves_project_idx ON site_reserves (project_id, status);
CREATE INDEX IF NOT EXISTS site_reserves_reception_idx ON site_reserves (reception_id, id);

CREATE TABLE IF NOT EXISTS site_reserve_events (
  id bigserial PRIMARY KEY,
  reserve_id bigint NOT NULL REFERENCES site_reserves(id),
  event text NOT NULL CHECK (event IN ('declared', 'rejected', 'lifted')),
  photo_id bigint REFERENCES site_photos(id),
  note text,
  guest_link_id bigint REFERENCES site_guest_links(id),
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS site_reserve_events_reserve_idx ON site_reserve_events (reserve_id, id);
`,
  },
  {
    // Prod 2 : documents chantier à faire signer au client (plan menuiserie, métré, choix…) par le moteur de
    // signature Nova+. Le fichier d'origine n'est jamais modifié ; rien n'est effacé (annulation = statut).
    id: "020_terrain_signatures",
    sql: `
CREATE TABLE IF NOT EXISTS site_sign_documents (
  id uuid PRIMARY KEY,
  project_id text NOT NULL,
  title text NOT NULL,
  category text NOT NULL DEFAULT 'autre' CHECK (category IN ('plan_menuiserie', 'plan', 'choix', 'modification', 'autre')),
  source_key text NOT NULL,
  source_name text NOT NULL DEFAULT '',
  source_type text NOT NULL DEFAULT '',
  document_key text NOT NULL,
  document_sha256 text NOT NULL,
  status text NOT NULL DEFAULT 'sent' CHECK (status IN ('sent', 'signed', 'cancelled')),
  signer_name text NOT NULL DEFAULT '',
  signer_email text NOT NULL DEFAULT '',
  signed_at timestamptz,
  signed_file_key text,
  signature_image_key text,
  cancelled_at timestamptz,
  cancelled_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS site_sign_documents_project_idx ON site_sign_documents (project_id, created_at);
ALTER TABLE signature_requests DROP CONSTRAINT IF EXISTS signature_requests_document_type_check;
ALTER TABLE signature_requests ADD CONSTRAINT signature_requests_document_type_check CHECK (document_type IN ('quote', 'st_contract', 'st_acceptance', 'site_document'));
`,
  },
  {
    // Nova Prod : mode hors connexion. Chaque saisie du terrain porte un identifiant tiré sur le téléphone ;
    // si elle est renvoyée (réseau coupé pendant l'envoi, file d'attente rejouée), le serveur rend la réponse
    // déjà donnée au lieu de l'enregistrer une deuxième fois. Journal purement technique : rien n'y est effacé.
    id: "021_terrain_hors_connexion",
    sql: `
CREATE TABLE IF NOT EXISTS site_offline_requests (
  request_id uuid PRIMARY KEY,
  user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  method text NOT NULL,
  path text NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'done', 'failed')),
  response_status smallint,
  response jsonb,
  attempts integer NOT NULL DEFAULT 1,
  captured_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS site_offline_requests_user_idx ON site_offline_requests (user_id, created_at);
`,
  },
  {
    // Suivi des tournages : commentaires sur les posts du feed Insta (Anis, Otar, Tommy). Suppression marquée.
    id: "022_tournages_commentaires",
    sql: `
CREATE TABLE IF NOT EXISTS tournages_comments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  post text NOT NULL,
  auteur text NOT NULL,
  texte text NOT NULL,
  deleted boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS tournages_comments_post_idx ON tournages_comments (post, created_at);
`,
  },
  {
    // Nova Prod : garantie de parfait achèvement (1 an après la réception signée, art. 1792-6 du Code civil).
    // Un désordre est une réserve de phase « gpa », hors PV : signalé par le client (lien) ou saisi par le
    // chargé de projet, il est qualifié (lot donc ST, délai) ou classé hors garantie (motif), puis levé comme
    // une réserve. Les réserves du PV restent en phase « reception » ; rien d'existant ne change.
    id: "023_parfait_achevement",
    sql: `
ALTER TABLE site_reserves ADD COLUMN IF NOT EXISTS phase text NOT NULL DEFAULT 'reception' CHECK (phase IN ('reception', 'gpa'));
ALTER TABLE site_reserves ADD COLUMN IF NOT EXISTS reported_on date;
ALTER TABLE site_reserves ADD COLUMN IF NOT EXISTS reported_link_id bigint REFERENCES site_guest_links(id);
ALTER TABLE site_reserves ALTER COLUMN lot_id DROP NOT NULL;
ALTER TABLE site_reserves ALTER COLUMN lot_name DROP NOT NULL;
ALTER TABLE site_reserves ALTER COLUMN due_on DROP NOT NULL;
ALTER TABLE site_reserves DROP CONSTRAINT IF EXISTS site_reserves_status_check;
ALTER TABLE site_reserves ADD CONSTRAINT site_reserves_status_check CHECK (status IN ('reported', 'open', 'declared', 'lifted', 'refused'));
ALTER TABLE site_reserve_events DROP CONSTRAINT IF EXISTS site_reserve_events_event_check;
ALTER TABLE site_reserve_events ADD CONSTRAINT site_reserve_events_event_check CHECK (event IN ('reported', 'qualified', 'refused', 'declared', 'rejected', 'lifted'));
CREATE INDEX IF NOT EXISTS site_reserves_phase_idx ON site_reserves (project_id, phase, status);
`,
  },
  {
    // Retours HSM du 14/12 : avancement libre de 0 à 100 % (fin des paliers de 25 %), et saisie possible
    // depuis la fiche chantier du bureau, sans photo (chantiers déjà avancés). Contraintes assouplies
    // seulement : aucune ligne existante ne change ; les saisies existantes restent « terrain ».
    id: "024_avancement_libre",
    sql: `
ALTER TABLE site_progress DROP CONSTRAINT IF EXISTS site_progress_percent_check;
ALTER TABLE site_progress ADD CONSTRAINT site_progress_percent_check CHECK (percent BETWEEN 0 AND 100);
ALTER TABLE site_progress ALTER COLUMN photo_id DROP NOT NULL;
ALTER TABLE site_progress ADD COLUMN IF NOT EXISTS source text NOT NULL DEFAULT 'terrain' CHECK (source IN ('terrain', 'bureau'));
ALTER TABLE site_progress_claims DROP CONSTRAINT IF EXISTS site_progress_claims_percent_check;
ALTER TABLE site_progress_claims ADD CONSTRAINT site_progress_claims_percent_check CHECK (percent BETWEEN 0 AND 100);
`,
  },
  {
    // PV de réception signé à distance par le client (moteur de signature Nova+) : un envoi = un
    // identifiant ; tant qu'il court, le brouillon est figé (le client signe exactement ce qu'il a reçu).
    id: "025_pv_a_distance",
    sql: `
ALTER TABLE site_receptions ADD COLUMN IF NOT EXISTS remote_id uuid;
ALTER TABLE site_receptions ADD COLUMN IF NOT EXISTS remote_sha256 text;
ALTER TABLE site_receptions ADD COLUMN IF NOT EXISTS remote_sent_at timestamptz;
CREATE UNIQUE INDEX IF NOT EXISTS site_receptions_remote_idx ON site_receptions (remote_id) WHERE remote_id IS NOT NULL;
ALTER TABLE signature_requests DROP CONSTRAINT IF EXISTS signature_requests_document_type_check;
ALTER TABLE signature_requests ADD CONSTRAINT signature_requests_document_type_check CHECK (document_type IN ('quote', 'st_contract', 'st_acceptance', 'site_document', 'site_reception'));
`,
  },
  {
    // Plans du logement (socle Archireport) : image du plan par niveau ; observations de visite, réserves et
    // désordres placés dessus (coordonnées 0 à 1, relatives à l'image) et rattachés à une pièce. Photos
    // étiquetées par pièce. Purement additif : rien n'est réécrit ; un plan retiré est seulement marqué.
    id: "026_plans_chantier",
    sql: `
CREATE TABLE IF NOT EXISTS site_plans (
  id bigserial PRIMARY KEY,
  project_id text NOT NULL,
  name text NOT NULL,
  file_key text NOT NULL,
  source text NOT NULL DEFAULT 'autre' CHECK (source IN ('architecte', 'client', 'releve', 'visuary', 'autre')),
  source_detail text,
  original_key text,
  original_page integer,
  removed_at timestamptz,
  removed_by uuid REFERENCES users(id),
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS site_plans_project_idx ON site_plans (project_id, id);
ALTER TABLE site_visit_items ADD COLUMN IF NOT EXISTS plan_id bigint REFERENCES site_plans(id);
ALTER TABLE site_visit_items ADD COLUMN IF NOT EXISTS plan_x real CHECK (plan_x BETWEEN 0 AND 1);
ALTER TABLE site_visit_items ADD COLUMN IF NOT EXISTS plan_y real CHECK (plan_y BETWEEN 0 AND 1);
ALTER TABLE site_visit_items ADD COLUMN IF NOT EXISTS room text;
ALTER TABLE site_reserves ADD COLUMN IF NOT EXISTS plan_id bigint REFERENCES site_plans(id);
ALTER TABLE site_reserves ADD COLUMN IF NOT EXISTS plan_x real CHECK (plan_x BETWEEN 0 AND 1);
ALTER TABLE site_reserves ADD COLUMN IF NOT EXISTS plan_y real CHECK (plan_y BETWEEN 0 AND 1);
ALTER TABLE site_reserves ADD COLUMN IF NOT EXISTS room text;
ALTER TABLE site_photos ADD COLUMN IF NOT EXISTS room text;
`,
  },
  {
    // Notification des messages du chantier par e-mail (client, sous-traitants, équipe de l'entreprise).
    // Un e-mail groupé au plus toutes les 3 heures par destinataire, seulement pour des messages pas encore lus.
    // url_box : adresse du lien invité, chiffrée avec NOVA_SECRET_KEY, pour remettre le bon lien dans l'e-mail
    // (le jeton lui-même reste vérifié par son empreinte). Purement additif.
    id: "027_notifications_messages",
    sql: `
ALTER TABLE site_guest_links ADD COLUMN IF NOT EXISTS url_box text;
CREATE TABLE IF NOT EXISTS site_message_notices (
  recipient text PRIMARY KEY,
  last_message_id bigint NOT NULL DEFAULT 0,
  notified_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);
`,
  },
  {
    // Retours HSM du 17/12. Visite supprimable par le chargé de projet ou le patron : elle est seulement
    // marquée « supprimée » (removed_at), jamais effacée, et se restaure depuis la liste des visites.
    // Photo de couverture du chantier (la façade) : chaque choix est une nouvelle ligne, la dernière fait foi ;
    // photo_id vide = couverture retirée. Purement additif.
    id: "028_visites_supprimees_couverture",
    sql: `
ALTER TABLE site_visits ADD COLUMN IF NOT EXISTS removed_at timestamptz;
ALTER TABLE site_visits ADD COLUMN IF NOT EXISTS removed_by uuid REFERENCES users(id);
CREATE TABLE IF NOT EXISTS site_project_covers (
  id bigserial PRIMARY KEY,
  project_id text NOT NULL,
  photo_id bigint REFERENCES site_photos(id),
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS site_project_covers_project_idx ON site_project_covers (project_id, id DESC);
`,
  },
  {
    // Devis et factures des sous-traitants par chantier (retour HSM du 17/12). Tables nouvelles seulement :
    // rien n'est modifié dans les données existantes. Rien ne s'efface (retrait et annulation avec motif).
    id: "029_devis_factures_st",
    sql: `
CREATE TABLE IF NOT EXISTS site_st_quotes (
  id bigserial PRIMARY KEY,
  project_id text NOT NULL,
  subcontractor_id uuid NOT NULL REFERENCES subcontractors(id),
  lot_ids jsonb NOT NULL DEFAULT '[]'::jsonb,
  lot_names jsonb NOT NULL DEFAULT '[]'::jsonb,
  ref text NOT NULL DEFAULT '',
  quote_on date,
  amount numeric(12,2) NOT NULL CHECK (amount > 0),
  schedule jsonb NOT NULL DEFAULT '[]'::jsonb,
  file_key text,
  note text NOT NULL DEFAULT '',
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_by uuid REFERENCES users(id),
  updated_at timestamptz,
  removed_at timestamptz,
  removed_by uuid REFERENCES users(id),
  remove_reason text
);
CREATE INDEX IF NOT EXISTS site_st_quotes_project_idx ON site_st_quotes (project_id, id);
CREATE TABLE IF NOT EXISTS site_st_invoices (
  id bigserial PRIMARY KEY,
  project_id text NOT NULL,
  subcontractor_id uuid NOT NULL REFERENCES subcontractors(id),
  quote_id bigint REFERENCES site_st_quotes(id),
  step_index integer,
  kind text NOT NULL DEFAULT 'invoice' CHECK (kind IN ('invoice', 'request')),
  ref text NOT NULL DEFAULT '',
  invoice_on date NOT NULL,
  due_on date,
  amount numeric(12,2) NOT NULL CHECK (amount > 0),
  file_key text,
  note text NOT NULL DEFAULT '',
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  notified_at timestamptz,
  approved_at timestamptz,
  approved_by uuid REFERENCES users(id),
  paid_on date,
  paid_by uuid REFERENCES users(id),
  paid_at timestamptz,
  cancelled_at timestamptz,
  cancelled_by uuid REFERENCES users(id),
  cancel_reason text
);
CREATE INDEX IF NOT EXISTS site_st_invoices_project_idx ON site_st_invoices (project_id, id);
`,
  },
  {
    // Dossiers photos (retours de Hans du 18/12) : un dossier par jour et par chantier, avec un nom facultatif.
    // Additive : aucune photo ne change de place, un nom vide remet le dossier à sa seule date.
    id: "030_dossiers_photos",
    sql: `
CREATE TABLE IF NOT EXISTS site_photo_folders (
  project_id text NOT NULL,
  day date NOT NULL,
  name text NOT NULL DEFAULT '',
  updated_by uuid REFERENCES users(id),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, day)
);
`,
  },
  {
    // Matériel reçu sur le chantier (cahier Nova Prod : « matériel livré ? » côté terrain). Le suivi de commandes
    // du bureau n'est jamais réécrit : la réception terrain est une ligne à part, annulable avec motif, jamais effacée.
    id: "031_livraisons_terrain",
    sql: `
CREATE TABLE IF NOT EXISTS site_deliveries (
  id bigserial PRIMARY KEY,
  project_id text NOT NULL,
  order_id text NOT NULL,
  order_label text NOT NULL DEFAULT '',
  lot_name text,
  received_on date NOT NULL,
  note text,
  photo_id bigint REFERENCES site_photos(id),
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  cancelled_at timestamptz,
  cancelled_by uuid REFERENCES users(id),
  cancel_reason text
);
CREATE UNIQUE INDEX IF NOT EXISTS site_deliveries_active_idx ON site_deliveries (project_id, order_id) WHERE cancelled_at IS NULL;
`,
  },
  {
    // iPaidThat (pré-comptabilité de l'entreprise), en lecture seule : copie locale des factures d'achat et de
    // vente, rattachement manuel de chaque facture à un chantier, journal des synchronisations.
    // Additive. Une facture disparue d'iPaidThat est marquée (gone_at), jamais effacée ; un rattachement se
    // retire avec un motif et reste dans l'historique.
    id: "032_ipaidthat",
    sql: `
CREATE TABLE IF NOT EXISTS ipaidthat_documents (
  ipt_id bigint PRIMARY KEY,
  kind text NOT NULL,
  label text NOT NULL DEFAULT '',
  invoice_number text NOT NULL DEFAULT '',
  provider_id bigint,
  provider_name text NOT NULL DEFAULT '',
  doc_date date,
  due_date date,
  total numeric(14,2) NOT NULL DEFAULT 0,
  vat numeric(14,2),
  amount_to_pay numeric(14,2) NOT NULL DEFAULT 0,
  currency text NOT NULL DEFAULT 'EUR',
  status text NOT NULL DEFAULT '',
  status_group text NOT NULL DEFAULT '',
  status_label text NOT NULL DEFAULT '',
  category text NOT NULL DEFAULT '',
  tags jsonb NOT NULL DEFAULT '[]'::jsonb,
  bank_count integer NOT NULL DEFAULT 0,
  bank_date date,
  paid_without_bank boolean NOT NULL DEFAULT false,
  is_deleted boolean NOT NULL DEFAULT false,
  paid_amount numeric(14,2) NOT NULL DEFAULT 0,
  paid_on date,
  list_hash text NOT NULL DEFAULT '',
  detail_at timestamptz,
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  synced_at timestamptz NOT NULL DEFAULT now(),
  gone_at timestamptz
);
CREATE INDEX IF NOT EXISTS ipaidthat_documents_kind_idx ON ipaidthat_documents (kind, doc_date);
CREATE TABLE IF NOT EXISTS ipaidthat_links (
  id bigserial PRIMARY KEY,
  ipt_id bigint NOT NULL REFERENCES ipaidthat_documents(ipt_id),
  project_id text NOT NULL,
  st_invoice_id bigint REFERENCES site_st_invoices(id),
  source text NOT NULL DEFAULT 'manuel',
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  removed_at timestamptz,
  removed_by uuid REFERENCES users(id),
  remove_reason text
);
CREATE UNIQUE INDEX IF NOT EXISTS ipaidthat_links_active_idx ON ipaidthat_links (ipt_id) WHERE removed_at IS NULL;
CREATE INDEX IF NOT EXISTS ipaidthat_links_project_idx ON ipaidthat_links (project_id);
CREATE TABLE IF NOT EXISTS ipaidthat_syncs (
  id bigserial PRIMARY KEY,
  trigger text NOT NULL DEFAULT 'auto',
  user_id uuid REFERENCES users(id),
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  ok boolean,
  error text,
  counts jsonb NOT NULL DEFAULT '{}'::jsonb
);
`,
  },
  {
    // Circuit iPaidThat (cahier des charges § 9 et module 6), toujours en lecture seule chez iPaidThat :
    // une facture rattachée précise son lot, sa commande de matériel ou l'échéance client qu'elle règle ;
    // un règlement vu dans iPaidThat passe la facture ST ou l'échéance en payée dans Nova, marqué « iPaidThat ».
    // Additive : colonnes nouvelles, rien de modifié ni d'effacé.
    id: "033_ipaidthat_circuit",
    sql: `
ALTER TABLE ipaidthat_links ADD COLUMN IF NOT EXISTS lot_id text;
ALTER TABLE ipaidthat_links ADD COLUMN IF NOT EXISTS lot_name text;
ALTER TABLE ipaidthat_links ADD COLUMN IF NOT EXISTS order_id text;
ALTER TABLE ipaidthat_links ADD COLUMN IF NOT EXISTS order_label text;
ALTER TABLE ipaidthat_links ADD COLUMN IF NOT EXISTS dossier_id uuid REFERENCES dossiers(id);
ALTER TABLE ipaidthat_links ADD COLUMN IF NOT EXISTS step_key text;
ALTER TABLE site_st_invoices ADD COLUMN IF NOT EXISTS paid_source text;
ALTER TABLE payments ADD COLUMN IF NOT EXISTS source text NOT NULL DEFAULT 'manuel';
`,
  },
  {
    // Messagerie du chantier (plan Nova Prod, « @mentions, vocaux ») : un message peut porter un vocal
    // (fichier audio rangé comme les photos, jamais effacé) et mentionner des personnes qui voient ce message
    // (un compte de l'entreprise ou un lien ST / client). Additive : rien de modifié ni d'effacé.
    id: "034_messages_mentions_vocaux",
    sql: `
ALTER TABLE site_messages ADD COLUMN IF NOT EXISTS audio_key text;
ALTER TABLE site_messages ADD COLUMN IF NOT EXISTS audio_seconds integer;
CREATE TABLE IF NOT EXISTS site_message_mentions (
  message_id bigint NOT NULL REFERENCES site_messages(id),
  user_id uuid REFERENCES users(id),
  guest_link_id bigint REFERENCES site_guest_links(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((user_id IS NULL) <> (guest_link_id IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS site_message_mentions_user_uq ON site_message_mentions (message_id, user_id) WHERE user_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS site_message_mentions_link_uq ON site_message_mentions (message_id, guest_link_id) WHERE guest_link_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS site_message_mentions_user_idx ON site_message_mentions (user_id);
CREATE INDEX IF NOT EXISTS site_message_mentions_link_idx ON site_message_mentions (guest_link_id);
`,
  },
  {
    // Résumé quotidien des messages (cahier Nova Prod : « résumé quotidien par e-mail pour ceux qui n'ouvrent pas
    // l'appli ») : jour du dernier résumé envoyé à chaque destinataire. Purement additif.
    id: "035_messages_resume_quotidien",
    sql: `
ALTER TABLE site_message_notices ADD COLUMN IF NOT EXISTS digest_on date;
`,
  },
];

async function migrate(db) {
  await db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    id text PRIMARY KEY,
    applied_at timestamptz NOT NULL DEFAULT now()
  )`);
  const done = new Set((await db.query("SELECT id FROM schema_migrations")).map((row) => row.id));
  const applied = [];
  for (const migration of MIGRATIONS) {
    if (done.has(migration.id)) continue;
    await db.tx(async (tx) => {
      await tx.exec(migration.sql);
      await tx.query("INSERT INTO schema_migrations (id) VALUES ($1)", [migration.id]);
    });
    applied.push(migration.id);
  }
  return applied;
}

// Rejoue le schéma complet dans la transaction en cours (search_path déjà positionné).
async function applySchemaInTransaction(tx) {
  await tx.exec(`CREATE TABLE schema_migrations (id text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
  for (const migration of MIGRATIONS) {
    await tx.exec(migration.sql);
    await tx.query("INSERT INTO schema_migrations (id) VALUES ($1)", [migration.id]);
  }
}

const SCHEMA_VERSION = MIGRATIONS[MIGRATIONS.length - 1].id;

module.exports = { MIGRATIONS, SCHEMA_VERSION, migrate, applySchemaInTransaction };
