-- ForceCorpTracking — Neon (PostgreSQL) Schema
-- Run this once against your Neon database to initialize tables.

-- ─────────────────────────────────────────────────
-- KEY-VALUE STORE
-- Mirrors the three localStorage keys the app uses:
--   fct_projects  — all projects (with embedded bid items & daily rows)
--   fct_lists     — dropdown lists
--   fct_cost_rows — cost-tracking rows
-- ─────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS app_data (
    key        TEXT PRIMARY KEY,
    value      JSONB        NOT NULL DEFAULT 'null',
    updated_at TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

-- Seed the three keys so GET requests always find a row.
INSERT INTO app_data (key, value) VALUES
    ('fct_projects',  '[]'),
    ('fct_lists',     '{}'),
    ('fct_cost_rows', '[]')
ON CONFLICT (key) DO NOTHING;

-- ─────────────────────────────────────────────────
-- NORMALIZED TABLES  (optional / future use)
-- These mirror schema.sql but in PostgreSQL syntax.
-- The app currently uses the app_data key-value table above.
-- These tables are here for reporting / analytics.
-- ─────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS cost_items (
    id                      SERIAL PRIMARY KEY,
    cost_code               TEXT NOT NULL,
    sub_code                TEXT,
    quantity                NUMERIC(14,4) NOT NULL DEFAULT 0,
    running_quantities      NUMERIC(14,4) NOT NULL DEFAULT 0,
    bid_item_cost           NUMERIC(14,4) NOT NULL DEFAULT 0,
    running_item_cost       NUMERIC(14,4) NOT NULL DEFAULT 0,
    past_avg                NUMERIC(14,4),
    status                  TEXT NOT NULL DEFAULT 'Active'
                            CHECK (status IN ('Active','Complete','On Hold','At Risk')),
    cumulative_labor_hours  NUMERIC(14,4) NOT NULL DEFAULT 0,
    days_worked             INTEGER       NOT NULL DEFAULT 0,
    num_laborers            INTEGER       NOT NULL DEFAULT 0,
    equip_total_cost        NUMERIC(14,4) NOT NULL DEFAULT 0,
    equipment_hours         NUMERIC(14,4) NOT NULL DEFAULT 0,
    created_at              TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
    updated_at              TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS daily_tracking (
    id               SERIAL PRIMARY KEY,
    date             DATE          NOT NULL,
    field_type       VARCHAR(255),
    employee         VARCHAR(255),
    cost_code        VARCHAR(255),
    sub_code         VARCHAR(255),
    job_class        VARCHAR(255),
    rate             NUMERIC(14,4) NOT NULL DEFAULT 0,
    labor_hours      NUMERIC(14,4) NOT NULL DEFAULT 0,
    equipment        VARCHAR(255),
    equip_unit_cost  NUMERIC(14,4) NOT NULL DEFAULT 0,
    equip_hours      NUMERIC(14,4) NOT NULL DEFAULT 0,
    material         TEXT,
    supplier         VARCHAR(255),
    po_num           VARCHAR(50),
    units_purchased  NUMERIC(14,4) NOT NULL DEFAULT 0,
    unit_cost        NUMERIC(14,4) NOT NULL DEFAULT 0,
    material_cost    NUMERIC(14,4) NOT NULL DEFAULT 0,
    quantity         NUMERIC(14,4) NOT NULL DEFAULT 0,
    created_at       TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
    updated_at       TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS dropdown_lists (
    id           SERIAL PRIMARY KEY,
    company_code TEXT         NOT NULL,
    list_name    VARCHAR(50)  NOT NULL,
    value        VARCHAR(255) NOT NULL,
    sort_order   INTEGER      NOT NULL DEFAULT 0,
    UNIQUE (company_code, list_name, value)
);

CREATE TABLE IF NOT EXISTS equipment_list (
    id         SERIAL PRIMARY KEY,
    name       VARCHAR(255) NOT NULL,
    unit_cost  NUMERIC(14,4) NOT NULL DEFAULT 0,
    sort_order INTEGER       NOT NULL DEFAULT 0
);

-- ─────────────────────────────────────────────────
-- DAILY TRACKING — per-row columns added for
-- scalable storage (rows live here, not in JSON blobs)
-- Safe to run on an existing DB: all use IF NOT EXISTS / DEFAULT.
-- ─────────────────────────────────────────────────
ALTER TABLE daily_tracking ADD COLUMN IF NOT EXISTS row_id               TEXT UNIQUE;
ALTER TABLE daily_tracking ADD COLUMN IF NOT EXISTS project_id           TEXT NOT NULL DEFAULT '';
ALTER TABLE daily_tracking ADD COLUMN IF NOT EXISTS company_code         TEXT NOT NULL DEFAULT '';
ALTER TABLE daily_tracking ADD COLUMN IF NOT EXISTS equip_total_override NUMERIC(14,4);
ALTER TABLE daily_tracking ADD COLUMN IF NOT EXISTS total_cost_override  NUMERIC(14,4);
ALTER TABLE daily_tracking ADD COLUMN IF NOT EXISTS num_laborers         NUMERIC(14,4);

CREATE INDEX IF NOT EXISTS idx_dt_company_project ON daily_tracking(company_code, project_id);
CREATE INDEX IF NOT EXISTS idx_dt_row_id          ON daily_tracking(row_id);
-- Prefix lookup for "every row payroll injected from timesheet entry N", whose
-- row_ids all start "ts<N>-". Un-approve/resplit/delete sweep on that prefix as
-- well as on timesheet_entry_id, so a row that lost its link is still removed.
-- text_pattern_ops is what makes LIKE 'ts42-%' index-backed under a non-C
-- collation; the plain idx_dt_row_id above cannot serve it.
CREATE INDEX IF NOT EXISTS idx_dt_row_id_prefix   ON daily_tracking(row_id text_pattern_ops);
CREATE INDEX IF NOT EXISTS idx_dt_company_date    ON daily_tracking(company_code, date);
CREATE INDEX IF NOT EXISTS idx_dt_company_cc      ON daily_tracking(company_code, cost_code, sub_code);

CREATE TABLE IF NOT EXISTS company_board (
    id           SERIAL PRIMARY KEY,
    company_code TEXT          NOT NULL,
    message      TEXT          NOT NULL,
    author_user  TEXT          NOT NULL,
    author_name  TEXT          NOT NULL DEFAULT '',
    completed    BOOLEAN       NOT NULL DEFAULT FALSE,
    created_at   TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_board_company ON company_board(company_code, created_at DESC);

CREATE TABLE IF NOT EXISTS deadlines (
    id            SERIAL PRIMARY KEY,
    company_code  TEXT          NOT NULL,
    message       TEXT          NOT NULL,
    deadline_date DATE,
    project_name  TEXT          NOT NULL DEFAULT '',
    author_user   TEXT          NOT NULL,
    created_at    TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_deadlines_company ON deadlines(company_code, deadline_date ASC);

-- ─────────────────────────────────────────────────
-- PROJECTS
-- One row per project per company.
-- ─────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS projects (
    id                TEXT PRIMARY KEY,         -- UUID from the app
    company_code      TEXT NOT NULL REFERENCES companies(code) ON DELETE CASCADE,
    name              TEXT NOT NULL,
    job_number        TEXT,
    start_date        DATE,
    target_completion DATE,
    pinned            BOOLEAN       NOT NULL DEFAULT FALSE,
    created_at        TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
    updated_at        TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_projects_company ON projects(company_code);

-- Projects table: add columns used by api/projects.js that were not in the
-- original CREATE TABLE.  All nullable or defaulted so existing rows survive.
ALTER TABLE projects ADD COLUMN IF NOT EXISTS status            TEXT;
ALTER TABLE projects ADD COLUMN IF NOT EXISTS contract_type     TEXT;
ALTER TABLE projects ADD COLUMN IF NOT EXISTS client            TEXT;
ALTER TABLE projects ADD COLUMN IF NOT EXISTS gc                TEXT;
ALTER TABLE projects ADD COLUMN IF NOT EXISTS pm                TEXT;
ALTER TABLE projects ADD COLUMN IF NOT EXISTS superintendent    TEXT;
ALTER TABLE projects ADD COLUMN IF NOT EXISTS estimator         TEXT;
ALTER TABLE projects ADD COLUMN IF NOT EXISTS client_contact    TEXT;
ALTER TABLE projects ADD COLUMN IF NOT EXISTS address           TEXT;
ALTER TABLE projects ADD COLUMN IF NOT EXISTS city_state        TEXT;
ALTER TABLE projects ADD COLUMN IF NOT EXISTS end_date          DATE;
ALTER TABLE projects ADD COLUMN IF NOT EXISTS contract_days     TEXT;
ALTER TABLE projects ADD COLUMN IF NOT EXISTS contract_amount   TEXT;
ALTER TABLE projects ADD COLUMN IF NOT EXISTS revised_amount    TEXT;
ALTER TABLE projects ADD COLUMN IF NOT EXISTS retention         TEXT;
ALTER TABLE projects ADD COLUMN IF NOT EXISTS scope             TEXT;
ALTER TABLE projects ADD COLUMN IF NOT EXISTS notes             TEXT;
ALTER TABLE projects ADD COLUMN IF NOT EXISTS sqft              TEXT;
ALTER TABLE projects ADD COLUMN IF NOT EXISTS prevailing_wage   BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE projects ADD COLUMN IF NOT EXISTS assigned_employees JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE projects ADD COLUMN IF NOT EXISTS assigned_equipment JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE projects ADD COLUMN IF NOT EXISTS sort_order        INTEGER NOT NULL DEFAULT 0;

-- ─────────────────────────────────────────────────
-- BID ITEMS
-- One row per bid line item, linked to a project.
-- ─────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS bid_items (
    id           TEXT PRIMARY KEY,              -- UUID from the app
    project_id   TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    company_code TEXT NOT NULL,
    cost_code    TEXT NOT NULL,
    sub_code     TEXT,
    description  TEXT,
    quantity     NUMERIC(14,4) NOT NULL DEFAULT 0,
    unit         TEXT,
    unit_cost    NUMERIC(14,4) NOT NULL DEFAULT 0,
    status       TEXT NOT NULL DEFAULT 'Active'
                 CHECK (status IN ('Active','Complete','On Hold','At Risk')),
    target_date  DATE,
    created_at   TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
    updated_at   TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

ALTER TABLE bid_items ADD COLUMN IF NOT EXISTS start_date    DATE;
ALTER TABLE bid_items ADD COLUMN IF NOT EXISTS is_complete   BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE bid_items ADD COLUMN IF NOT EXISTS change_orders JSONB   NOT NULL DEFAULT '[]'::jsonb;

CREATE INDEX IF NOT EXISTS idx_bid_items_project    ON bid_items(project_id);
CREATE INDEX IF NOT EXISTS idx_bid_items_company_cc ON bid_items(company_code, cost_code, sub_code);

-- ─────────────────────────────────────────────────
-- EMPLOYEES
-- One row per employee per company, with rate info.
-- ─────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS employees (
    id           SERIAL PRIMARY KEY,
    company_code TEXT          NOT NULL REFERENCES companies(code) ON DELETE CASCADE,
    name         TEXT          NOT NULL,
    job_class    TEXT,
    rate         NUMERIC(10,4),                 -- default/standard rate
    pw_rate      NUMERIC(10,4),                 -- prevailing wage rate
    non_pw_rate  NUMERIC(10,4),                 -- non-prevailing wage rate
    sort_order   INTEGER       NOT NULL DEFAULT 0,
    active       BOOLEAN       NOT NULL DEFAULT TRUE,
    created_at   TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
    updated_at   TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
    UNIQUE (company_code, name)
);

CREATE INDEX IF NOT EXISTS idx_employees_company ON employees(company_code);

-- ─────────────────────────────────────────────────
-- EQUIPMENT LIST  (add company scoping)
-- ─────────────────────────────────────────────────
ALTER TABLE equipment_list ADD COLUMN IF NOT EXISTS company_code TEXT REFERENCES companies(code) ON DELETE CASCADE;
ALTER TABLE equipment_list ADD COLUMN IF NOT EXISTS active       BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE equipment_list ADD COLUMN IF NOT EXISTS created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE equipment_list ADD COLUMN IF NOT EXISTS updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW();

-- Drop the old global unique constraint on name (if it exists from initial schema)
-- and replace with a per-company constraint so multiple companies can share equipment names.
ALTER TABLE equipment_list DROP CONSTRAINT IF EXISTS equipment_list_name_key;

CREATE UNIQUE INDEX IF NOT EXISTS idx_equipment_company_name ON equipment_list(company_code, name)
  WHERE company_code IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_equipment_company ON equipment_list(company_code);

-- ─────────────────────────────────────────────────
-- COST ITEMS  (add company + project scoping)
-- ─────────────────────────────────────────────────
ALTER TABLE cost_items ADD COLUMN IF NOT EXISTS company_code TEXT;
ALTER TABLE cost_items ADD COLUMN IF NOT EXISTS project_id   TEXT;
ALTER TABLE cost_items ADD COLUMN IF NOT EXISTS description  TEXT;

CREATE INDEX IF NOT EXISTS idx_cost_items_company_project ON cost_items(company_code, project_id);

-- ─────────────────────────────────────────────────
-- DROPDOWN LISTS  (add company scoping if upgrading
-- from old schema that lacked company_code)
-- ─────────────────────────────────────────────────
ALTER TABLE dropdown_lists ADD COLUMN IF NOT EXISTS company_code TEXT NOT NULL DEFAULT '';
ALTER TABLE dropdown_lists DROP CONSTRAINT IF EXISTS dropdown_lists_list_name_value_key;
CREATE UNIQUE INDEX IF NOT EXISTS idx_dropdown_company_list_value ON dropdown_lists(company_code, list_name, value);
CREATE INDEX IF NOT EXISTS idx_dropdown_company ON dropdown_lists(company_code);

-- ─────────────────────────────────────────────────
-- SUPPLIERS
-- ─────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS suppliers (
    id           SERIAL PRIMARY KEY,
    company_code TEXT          NOT NULL REFERENCES companies(code) ON DELETE CASCADE,
    name         TEXT          NOT NULL,
    contact_name TEXT,
    phone        TEXT,
    email        TEXT,
    sort_order   INTEGER       NOT NULL DEFAULT 0,
    active       BOOLEAN       NOT NULL DEFAULT TRUE,
    created_at   TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
    UNIQUE (company_code, name)
);

CREATE INDEX IF NOT EXISTS idx_suppliers_company ON suppliers(company_code);

-- ─────────────────────────────────────────────────
-- PURCHASE ORDERS
-- ─────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS purchase_orders (
    id           TEXT PRIMARY KEY,              -- UUID from the app
    company_code TEXT          NOT NULL REFERENCES companies(code) ON DELETE CASCADE,
    project_id   TEXT,
    po_num       TEXT          NOT NULL,
    supplier     TEXT,
    material     TEXT,
    cost_code    TEXT,
    sub_code     TEXT,
    total_units  NUMERIC(14,4) NOT NULL DEFAULT 0,
    unit_cost    NUMERIC(14,4) NOT NULL DEFAULT 0,
    total_cost   NUMERIC(14,4) NOT NULL DEFAULT 0,
    status       TEXT          NOT NULL DEFAULT 'Open'
                 CHECK (status IN ('Open','Partial','Complete','Cancelled')),
    notes        TEXT,
    created_at   TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
    updated_at   TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_po_company         ON purchase_orders(company_code);
CREATE INDEX IF NOT EXISTS idx_po_company_project ON purchase_orders(company_code, project_id);
CREATE INDEX IF NOT EXISTS idx_po_num             ON purchase_orders(company_code, po_num);

-- ─────────────────────────────────────────────────
-- PO DELIVERIES
-- Tracks individual deliveries against a PO.
-- ─────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS po_deliveries (
    id              SERIAL PRIMARY KEY,
    po_id           TEXT          NOT NULL REFERENCES purchase_orders(id) ON DELETE CASCADE,
    company_code    TEXT          NOT NULL,
    delivery_date   DATE,
    units_delivered NUMERIC(14,4) NOT NULL DEFAULT 0,
    unit_cost       NUMERIC(14,4) NOT NULL DEFAULT 0,
    delivery_cost   NUMERIC(14,4) NOT NULL DEFAULT 0,
    notes           TEXT,
    created_at      TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_po_deliveries_po      ON po_deliveries(po_id);
CREATE INDEX IF NOT EXISTS idx_po_deliveries_company ON po_deliveries(company_code);

-- ─────────────────────────────────────────────────
-- INVENTORY ITEMS
-- Tracks infill material and other inventory.
-- ─────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS inventory_items (
    id           SERIAL PRIMARY KEY,
    company_code TEXT          NOT NULL REFERENCES companies(code) ON DELETE CASCADE,
    project_id   TEXT,
    infill_type  TEXT          NOT NULL,
    location     TEXT,
    quantity     NUMERIC(14,4) NOT NULL DEFAULT 0,
    unit         TEXT,
    unit_cost    NUMERIC(14,4),
    notes        TEXT,
    date_added   DATE,
    created_at   TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
    updated_at   TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_inventory_company ON inventory_items(company_code);
CREATE INDEX IF NOT EXISTS idx_inventory_project ON inventory_items(company_code, project_id);

-- ─────────────────────────────────────────────────
-- TRUCKING ENTRIES
-- One row per trucking entry from the Trucking tab.
-- Financial detail (hours, equip cost) also flows
-- through daily_tracking via tr_row_id.
-- ─────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS trucking_entries (
    id              TEXT PRIMARY KEY,              -- UUID from the app
    company_code    TEXT          NOT NULL REFERENCES companies(code) ON DELETE CASCADE,
    tr_number       TEXT,
    driver          TEXT,
    truck_type      TEXT,
    project_id      TEXT,
    date            DATE,
    material_hauled TEXT,
    loads           NUMERIC(10,2),
    rate            NUMERIC(10,4),
    hours           NUMERIC(10,4),
    status          TEXT          NOT NULL DEFAULT 'pending',
    notes           TEXT,
    cost_code       TEXT,
    sub_code        TEXT,
    created_at      TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
    updated_at      TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_trucking_company ON trucking_entries(company_code);
CREATE INDEX IF NOT EXISTS idx_trucking_project ON trucking_entries(company_code, project_id);
CREATE INDEX IF NOT EXISTS idx_trucking_date    ON trucking_entries(company_code, date);

-- ─────────────────────────────────────────────────
-- SCALE MANUAL ENTRIES
-- Snapshots sent from Cost Tracking to the
-- Scale of Economy analysis tab.
-- ─────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS scale_manual_entries (
    id            TEXT PRIMARY KEY,               -- UUID from the app
    company_code  TEXT          NOT NULL REFERENCES companies(code) ON DELETE CASCADE,
    label         TEXT,
    cost_code     TEXT,
    sub_code      TEXT,
    run_qty       NUMERIC(14,4),
    total_cost    NUMERIC(14,4),
    labor_hrs     NUMERIC(14,4),
    equip_hrs     NUMERIC(14,4),
    bid_qty       NUMERIC(14,4),
    bid_unit_cost NUMERIC(14,4),
    created_at    DATE
);

CREATE INDEX IF NOT EXISTS idx_scale_manual_company ON scale_manual_entries(company_code);

-- ─────────────────────────────────────────────────
-- MIGRATION: add columns needed by REST endpoints
-- ─────────────────────────────────────────────────

-- po_deliveries: extra fields to store frontend line shape
ALTER TABLE po_deliveries ADD COLUMN IF NOT EXISTS line_id       TEXT;
ALTER TABLE po_deliveries ADD COLUMN IF NOT EXISTS invoice_num   TEXT;
ALTER TABLE po_deliveries ADD COLUMN IF NOT EXISTS tax           NUMERIC(14,4) NOT NULL DEFAULT 0;
ALTER TABLE po_deliveries ADD COLUMN IF NOT EXISTS employee      TEXT;
ALTER TABLE po_deliveries ADD COLUMN IF NOT EXISTS po_row_id     TEXT;

-- purchase_orders: frontend uses po_number, title, date_created, status audit
ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS po_num            TEXT;
ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS title             TEXT;
ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS date_created      DATE;
ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS status_changed_at TIMESTAMPTZ;
ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS status_changed_by TEXT;
-- Drop the strict status check so any app status value is accepted
ALTER TABLE purchase_orders DROP CONSTRAINT IF EXISTS purchase_orders_status_check;
-- Division column so turf and paving POs are stored separately
ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS division TEXT NOT NULL DEFAULT 'turf';
CREATE INDEX IF NOT EXISTS idx_po_company_division ON purchase_orders(company_code, division);
-- Which screen raised the order. NULL for one entered on a division's own
-- Purchase Orders tab, 'purchasing' for one raised centrally in the Purchase
-- Orders division. The division column already says which job ledger the order
-- belongs to; this says who typed it, which is what the division's tab needs in
-- order to label an order that arrived from somewhere else.
ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS origin TEXT;
-- Who raised the order (its creation stamp, shown under its status beside the
-- status-change byline). The stamp's time goes in the row's own created_at,
-- which for an order raised before the stamp existed stays the time the row was
-- first written — so created_at is the order's creation time only where this
-- column is set.
ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS created_by TEXT;
-- An order split between jobs: the jobs it books to besides its own
-- project_id, each with its codes — [{ id, project_id, cost_code, sub_code }]
-- — and, per delivery, which of them it is for (split_id; NULL for the order's
-- own job). A copy of the blob's `splits` and `split`, like every other column
-- here, so the recovery fallback in api/purchase-orders.js rebuilds a split
-- order as one. See "One order, several jobs" in api/lib/po-sync.js.
ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS splits   JSONB;
ALTER TABLE po_deliveries   ADD COLUMN IF NOT EXISTS split_id TEXT;

-- trucking_entries: add tr_row_id, status audit, and division columns
ALTER TABLE trucking_entries ADD COLUMN IF NOT EXISTS tr_row_id          TEXT;
ALTER TABLE trucking_entries ADD COLUMN IF NOT EXISTS status_changed_at  TIMESTAMPTZ;
ALTER TABLE trucking_entries ADD COLUMN IF NOT EXISTS status_changed_by  TEXT;
ALTER TABLE trucking_entries ADD COLUMN IF NOT EXISTS division           TEXT NOT NULL DEFAULT 'turf';
CREATE INDEX IF NOT EXISTS idx_trucking_division ON trucking_entries(company_code, division);

-- daily_tracking: add division column
ALTER TABLE daily_tracking ADD COLUMN IF NOT EXISTS division TEXT NOT NULL DEFAULT 'turf';
CREATE INDEX IF NOT EXISTS idx_dt_division ON daily_tracking(company_code, division);
-- The rows of a division changed since a time (the change feed open job pages
-- and Mathis read). scripts/run-schema.js builds it without holding writes up
-- (CREATE INDEX CONCURRENTLY) before this file runs, so on a live database
-- this line finds it there. Plain here: a CONCURRENTLY line cannot run inside
-- a script sent as one string.
CREATE INDEX IF NOT EXISTS idx_dt_company_division_updated ON daily_tracking (company_code, division, updated_at);

-- company_board: add division column so each division has its own board
ALTER TABLE company_board ADD COLUMN IF NOT EXISTS division TEXT NOT NULL DEFAULT 'turf';
CREATE INDEX IF NOT EXISTS idx_board_division ON company_board(company_code, division, created_at DESC);

-- deadlines: add division column so each division has its own deadlines
ALTER TABLE deadlines ADD COLUMN IF NOT EXISTS division TEXT NOT NULL DEFAULT 'turf';
CREATE INDEX IF NOT EXISTS idx_deadlines_division ON deadlines(company_code, division, deadline_date ASC);

-- ─────────────────────────────────────────────────
-- DIVISION VALUE GUARD
-- A CHECK constraint on every division-aware table so a typo or stray
-- value can never insert orphan rows that bypass the division allowlist.
-- The DEFAULT 'turf' is intentionally kept for backward compatibility
-- with tracker.html (turf), which omits ?division= in some legacy paths.
-- New code (paving/kiewit/dust/trucking/intercompany) MUST pass division explicitly.
-- DROP-then-ADD is idempotent and safe to re-run on every deploy.
-- ─────────────────────────────────────────────────
ALTER TABLE purchase_orders   DROP CONSTRAINT IF EXISTS purchase_orders_division_chk;
-- 'purchase_orders' is the central-purchasing division. Only its GENERAL
-- (non-job) orders carry it: an order raised there against a job division is
-- stored under that division, which is what puts it in that division's own
-- Purchase Orders tab without a second copy to reconcile. 'quarry' is a
-- purchasing division with no jobs — its orders are filed here but never cost
-- a job, so daily_tracking_division_chk below deliberately does not admit it.
ALTER TABLE purchase_orders   ADD  CONSTRAINT purchase_orders_division_chk   CHECK (division IN ('turf','dust','paving','kiewit','mansio','trucking','intercompany','quarry','purchase_orders'));

ALTER TABLE trucking_entries  DROP CONSTRAINT IF EXISTS trucking_entries_division_chk;
ALTER TABLE trucking_entries  ADD  CONSTRAINT trucking_entries_division_chk  CHECK (division IN ('turf','dust','paving','kiewit','mansio','trucking','intercompany'));

ALTER TABLE daily_tracking    DROP CONSTRAINT IF EXISTS daily_tracking_division_chk;
ALTER TABLE daily_tracking    ADD  CONSTRAINT daily_tracking_division_chk    CHECK (division IN ('turf','dust','paving','kiewit','mansio','trucking','intercompany'));

ALTER TABLE company_board     DROP CONSTRAINT IF EXISTS company_board_division_chk;
ALTER TABLE company_board     ADD  CONSTRAINT company_board_division_chk     CHECK (division IN ('turf','dust','paving','kiewit','mansio','trucking','intercompany'));

ALTER TABLE deadlines         DROP CONSTRAINT IF EXISTS deadlines_division_chk;
ALTER TABLE deadlines         ADD  CONSTRAINT deadlines_division_chk         CHECK (division IN ('turf','dust','paving','kiewit','mansio','trucking','intercompany'));

-- ─────────────────────────────────────────────────
-- DUST CONTROL ENTRIES
-- One row per job entry from the Dust Control tab.
-- Computed fields (v1Total, ubTotal, invTotal) are
-- derived from stored values + ub_rate setting; they
-- are NOT stored here to avoid drift.
-- ─────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS dust_control_entries (
    id              TEXT PRIMARY KEY,              -- app-generated uid
    company_code    TEXT          NOT NULL REFERENCES companies(code) ON DELETE CASCADE,
    date            DATE,
    start_time      TEXT,                          -- "HH:MM" string
    end_time        TEXT,                          -- "HH:MM" string
    company         TEXT,
    company_man     TEXT,
    location        TEXT,
    state           TEXT,
    vehicle1        TEXT,
    v1_unit         TEXT,
    v1_rate         NUMERIC(10,4),
    vehicle2        TEXT,
    v2_unit         TEXT,
    v2_rate         NUMERIC(10,4),
    gallons_ub      NUMERIC(10,4),
    inv_number      TEXT,
    inv_sent        DATE,
    inv_received    DATE,
    inv_status      TEXT,
    cm_approval     TEXT,
    inv_location    TEXT,
    created_at      TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
    updated_at      TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_dust_company      ON dust_control_entries(company_code);
CREATE INDEX IF NOT EXISTS idx_dust_company_date ON dust_control_entries(company_code, date);
CREATE INDEX IF NOT EXISTS idx_dust_company_co   ON dust_control_entries(company_code, company);

ALTER TABLE dust_control_entries ADD COLUMN IF NOT EXISTS cm_approval  TEXT;
ALTER TABLE dust_control_entries ADD COLUMN IF NOT EXISTS inv_location TEXT;
-- What the gallons are of, picked from Manage Lists → Materials. Blank reads as UB.
ALTER TABLE dust_control_entries ADD COLUMN IF NOT EXISTS material     TEXT;

-- ─────────────────────────────────────────────────
-- DUST CONTROL AUDIT LOG
-- One row per INSERT / UPDATE / DELETE on dust_control_entries.
-- Populated by the /api/dust-rows PUT handler by diffing the
-- incoming list against current DB state.
--
-- The `source` column distinguishes which dust tab produced the
-- entry: 'tracking'      = Dust Control Tracking grid
--        'other-billing' = Other Billing grid
-- ─────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS dust_control_audit_log (
    id            BIGSERIAL PRIMARY KEY,
    company_code  TEXT          NOT NULL REFERENCES companies(code) ON DELETE CASCADE,
    row_id        TEXT          NOT NULL,
    action        TEXT          NOT NULL CHECK (action IN ('INSERT','UPDATE','DELETE')),
    user_id       INTEGER,
    username      TEXT,
    changes       JSONB,
    snapshot      JSONB,
    source        TEXT          NOT NULL DEFAULT 'tracking',
    created_at    TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

-- Idempotent migration: must run BEFORE the source-aware index so existing
-- audit tables (created before the column existed) get the column first.
ALTER TABLE dust_control_audit_log ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'tracking';

CREATE INDEX IF NOT EXISTS idx_dust_audit_company    ON dust_control_audit_log(company_code, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_dust_audit_row        ON dust_control_audit_log(row_id);
CREATE INDEX IF NOT EXISTS idx_dust_audit_company_at ON dust_control_audit_log(company_code, created_at);
CREATE INDEX IF NOT EXISTS idx_dust_audit_company_src ON dust_control_audit_log(company_code, source, created_at DESC);

-- ─────────────────────────────────────────────────
-- TRUCK DIVISION ENTRIES
-- One row per job entry from the Trucking Division tab.
-- Replaces fct_truck_division JSON blob.
-- ─────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS truck_division_entries (
    id                TEXT PRIMARY KEY,
    company_code      TEXT          NOT NULL REFERENCES companies(code) ON DELETE CASCADE,
    task_number       TEXT,
    actual_date       DATE,
    driver            TEXT,
    unit              TEXT,
    actual_start      TEXT,                          -- HH:MM string
    actual_end        TEXT,                          -- HH:MM string
    total_hours       NUMERIC(10,4),
    -- The fee this haul bills at. Derived on write when the trucking office has
    -- set a backup fee on a payroll row: the two columns below record that.
    haul_fee          NUMERIC(10,4),
    haul_fee_override NUMERIC(10,4),
    haul_fee_payroll  NUMERIC(10,4),
    customer          TEXT,
    description       TEXT,
    division          TEXT,
    notes             TEXT,
    -- Invoice sub-row fields
    qb_invoice        TEXT,
    invoiced_date     DATE,
    invoice_sent_date DATE,
    invoice_status    TEXT          NOT NULL DEFAULT 'Unpaid',
    date_paid         DATE,
    created_at        TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
    updated_at        TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

-- The trucking office's backup haul fee, and payroll's own figure behind it.
-- haul_fee above is the DERIVED one (the override when one stands, payroll's
-- number otherwise), so every reader that prices a haul off this table keeps
-- reading one column. These two say where that number came from — see "The
-- backup haul fee" in api/lib/truck-injected.js. NULL on every row nobody has
-- overridden, which is nearly all of them.
ALTER TABLE truck_division_entries ADD COLUMN IF NOT EXISTS haul_fee_override NUMERIC(10,4);
ALTER TABLE truck_division_entries ADD COLUMN IF NOT EXISTS haul_fee_payroll  NUMERIC(10,4);

CREATE INDEX IF NOT EXISTS idx_tde_company      ON truck_division_entries(company_code);
CREATE INDEX IF NOT EXISTS idx_tde_company_date ON truck_division_entries(company_code, actual_date);
CREATE INDEX IF NOT EXISTS idx_tde_driver       ON truck_division_entries(company_code, driver);
CREATE INDEX IF NOT EXISTS idx_tde_customer     ON truck_division_entries(company_code, customer);

-- ─────────────────────────────────────────────────
-- TRUCK DIVISION UNITS
-- Truck unit roster per company (name + unit number).
-- Drivers/customers stored in dropdown_lists with
-- list_name = 'truck_drivers' / 'truck_customers'.
-- ─────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS truck_division_units (
    id           SERIAL PRIMARY KEY,
    company_code TEXT          NOT NULL REFERENCES companies(code) ON DELETE CASCADE,
    name         TEXT          NOT NULL,
    number       TEXT,
    -- What kind of truck it is (triaxle, lowboy, spray…). The dispatch sheet
    -- is sectioned by it; without one it falls back to reading the unit's name.
    type         TEXT,
    sort_order   INTEGER       NOT NULL DEFAULT 0,
    UNIQUE (company_code, name)
);

ALTER TABLE truck_division_units ADD COLUMN IF NOT EXISTS type TEXT;

CREATE INDEX IF NOT EXISTS idx_tdu_company ON truck_division_units(company_code);

-- ─────────────────────────────────────────────────
-- DUST CONTROL CONFIG
-- Replaces dust_settings and dust_lists JSON blobs.
-- ─────────────────────────────────────────────────

-- Per-company settings (ub_rate, etc.)
CREATE TABLE IF NOT EXISTS dust_settings (
    company_code TEXT PRIMARY KEY REFERENCES companies(code) ON DELETE CASCADE,
    ub_rate      NUMERIC(10,4) NOT NULL DEFAULT 0,
    updated_at   TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

-- Vehicle/equipment roster
CREATE TABLE IF NOT EXISTS dust_equipment (
    id            TEXT PRIMARY KEY,              -- app-generated uid
    company_code  TEXT          NOT NULL REFERENCES companies(code) ON DELETE CASCADE,
    name          TEXT          NOT NULL,
    unit_number   TEXT,
    vehicle_rate  NUMERIC(10,4),
    sort_order    INTEGER       NOT NULL DEFAULT 0,
    UNIQUE (company_code, name)
);

CREATE INDEX IF NOT EXISTS idx_dust_equip_company ON dust_equipment(company_code);

-- Customer companies
CREATE TABLE IF NOT EXISTS dust_companies (
    id            TEXT PRIMARY KEY,              -- app-generated uid
    company_code  TEXT          NOT NULL REFERENCES companies(code) ON DELETE CASCADE,
    name          TEXT          NOT NULL,
    tier          TEXT          NOT NULL DEFAULT '',
    v1_rate       NUMERIC(10,4),                 -- default Vehicle 1 rate for this customer
    v2_rate       NUMERIC(10,4),                 -- default Vehicle 2 rate for this customer
    ub_rate       NUMERIC(10,4),                 -- per-customer UB $/gal override (NULL = use dust_settings.ub_rate)
    sort_order    INTEGER       NOT NULL DEFAULT 0,
    UNIQUE (company_code, name)
);

ALTER TABLE dust_companies ADD COLUMN IF NOT EXISTS v1_rate NUMERIC(10,4);
ALTER TABLE dust_companies ADD COLUMN IF NOT EXISTS v2_rate NUMERIC(10,4);
ALTER TABLE dust_companies ADD COLUMN IF NOT EXISTS ub_rate NUMERIC(10,4);

CREATE INDEX IF NOT EXISTS idx_dust_co_company ON dust_companies(company_code);

-- Locations per customer company
CREATE TABLE IF NOT EXISTS dust_company_locations (
    id              TEXT PRIMARY KEY,            -- app-generated uid
    dust_company_id TEXT          NOT NULL REFERENCES dust_companies(id) ON DELETE CASCADE,
    name            TEXT          NOT NULL,
    state           TEXT,
    sort_order      INTEGER       NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_dust_loc_company ON dust_company_locations(dust_company_id);

-- Personnel (company men) per customer company
CREATE TABLE IF NOT EXISTS dust_company_personnel (
    id              TEXT PRIMARY KEY,            -- app-generated uid
    dust_company_id TEXT          NOT NULL REFERENCES dust_companies(id) ON DELETE CASCADE,
    name            TEXT          NOT NULL,
    sort_order      INTEGER       NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_dust_pers_company ON dust_company_personnel(dust_company_id);

-- Employees, materials, states, and MU options stored in dropdown_lists:
--   list_name = 'dust_employees'  (strings)
--   list_name = 'dust_materials'  (strings)
--   list_name = 'dust_states'     (strings)
--   list_name = 'dust_mu'         (strings) — Other Billing "MU" dropdown

-- ─────────────────────────────────────────────────
-- INTERCOMPANY BILLING
-- Mirrors fct_intercompany_companies and
-- fct_intercompany_billing_entries JSON blobs.
-- ─────────────────────────────────────────────────

-- Companies eligible for intercompany billing
CREATE TABLE IF NOT EXISTS intercompany_companies (
    id            TEXT PRIMARY KEY,              -- app-generated uid
    company_code  TEXT          NOT NULL REFERENCES companies(code) ON DELETE CASCADE,
    name          TEXT          NOT NULL,
    divisions     TEXT[]        NOT NULL DEFAULT '{}',
    notes         TEXT,
    updated_at    TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
    UNIQUE (company_code, name)
);

CREATE INDEX IF NOT EXISTS idx_ic_co_company ON intercompany_companies(company_code);

-- Billing entries sent from trucking or dust control to an intercompany company
CREATE TABLE IF NOT EXISTS intercompany_billing_entries (
    id                TEXT PRIMARY KEY,          -- app-generated uid
    company_code      TEXT          NOT NULL REFERENCES companies(code) ON DELETE CASCADE,
    source            TEXT          NOT NULL,    -- 'trucking' | 'dust'
    source_id         TEXT          NOT NULL,    -- id of the originating entry
    company_id        TEXT,                      -- references intercompany_companies.id
    company_name      TEXT,
    actual_date       DATE,
    total_hours       NUMERIC(10,4),
    total             NUMERIC(10,4),             -- invoice total billed to customer
    sent_at           TIMESTAMPTZ,
    sent_by           TEXT,
    -- Trucking-specific fields
    task_number       TEXT,
    driver            TEXT,
    unit              TEXT,
    actual_start      TEXT,
    actual_end        TEXT,
    haul_fee          NUMERIC(10,4),
    customer          TEXT,
    description       TEXT,
    division          TEXT,
    notes             TEXT,
    qb_invoice        TEXT,
    invoiced_date     DATE,
    invoice_sent_date DATE,
    invoice_status    TEXT,
    date_paid         DATE,
    -- Dust-specific fields
    location          TEXT,
    company_man       TEXT,
    vehicle1          TEXT,
    v1_unit           TEXT,
    v1_rate           NUMERIC(10,4),
    v1_total          NUMERIC(10,4),
    vehicle2          TEXT,
    v2_unit           TEXT,
    v2_rate           NUMERIC(10,4),
    v2_total          NUMERIC(10,4),
    gallons_ub        NUMERIC(10,4),
    ub_total          NUMERIC(10,4),
    inv_number        TEXT,
    inv_status        TEXT,
    -- Dust "Other Billing" fields (source = 'dust-other-billing'). That grid
    -- bills material + trucking per load rather than by vehicle-hours, so it
    -- shares only total / driver / inv_number with the tracking shape above.
    truck_number      TEXT,
    trailer_number    TEXT,
    destination       TEXT,
    state             TEXT,
    material          TEXT,
    gallons_bags      NUMERIC(10,4),
    price_per_unit    NUMERIC(10,4),
    material_total    NUMERIC(10,4),
    trucking_hrs      NUMERIC(10,4),
    trucking_rate     NUMERIC(10,4),
    trucking_total    NUMERIC(10,4),
    comments          TEXT,
    -- Dust "EES Other" fields (source = 'dust-ees-other'). Hours × rate rather
    -- than material, so it adds a rate plus the job's own identifiers.
    -- ees_name rather than name: the entry's "Name" column is a job-side label
    -- and must not be confused with company_name above.
    rate              NUMERIC(10,4),
    ees_name          TEXT,
    job_number        TEXT,
    billing           TEXT,
    updated_at        TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_ic_be_company      ON intercompany_billing_entries(company_code);
CREATE INDEX IF NOT EXISTS idx_ic_be_company_date ON intercompany_billing_entries(company_code, actual_date);
CREATE INDEX IF NOT EXISTS idx_ic_be_source       ON intercompany_billing_entries(company_code, source);
CREATE INDEX IF NOT EXISTS idx_ic_be_ic_company   ON intercompany_billing_entries(company_code, company_id);

-- ─────────────────────────────────────────────────
-- QUARRY DIVISION
-- Mirrors fct_quarry_daily, fct_quarry_crushing,
-- fct_quarry_sales, and fct_quarry_lists JSON blobs.
-- Computed totals are stored on each row (computed
-- in the sync layer) so SQL reports don't need to
-- redo the math. The JSON blob in app_data remains
-- the write path; these tables shadow it for reporting.
-- ─────────────────────────────────────────────────

-- Lists: locations, products, customers, employees, equipment, tasks
CREATE TABLE IF NOT EXISTS quarry_locations (
    id           TEXT NOT NULL,
    company_code TEXT NOT NULL REFERENCES companies(code) ON DELETE CASCADE,
    name         TEXT NOT NULL,
    sort_order   INTEGER       NOT NULL DEFAULT 0,
    updated_at   TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
    PRIMARY KEY (company_code, id)
);
CREATE INDEX IF NOT EXISTS idx_quarry_loc_company ON quarry_locations(company_code);

CREATE TABLE IF NOT EXISTS quarry_products (
    id           TEXT NOT NULL,
    company_code TEXT NOT NULL REFERENCES companies(code) ON DELETE CASCADE,
    name         TEXT NOT NULL,
    sort_order   INTEGER       NOT NULL DEFAULT 0,
    updated_at   TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
    PRIMARY KEY (company_code, id)
);
CREATE INDEX IF NOT EXISTS idx_quarry_prod_company ON quarry_products(company_code);

CREATE TABLE IF NOT EXISTS quarry_customers (
    id           TEXT NOT NULL,
    company_code TEXT NOT NULL REFERENCES companies(code) ON DELETE CASCADE,
    name         TEXT NOT NULL,
    sort_order   INTEGER       NOT NULL DEFAULT 0,
    updated_at   TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
    PRIMARY KEY (company_code, id)
);
CREATE INDEX IF NOT EXISTS idx_quarry_cust_company ON quarry_customers(company_code);

CREATE TABLE IF NOT EXISTS quarry_employees (
    id           TEXT NOT NULL,
    company_code TEXT NOT NULL REFERENCES companies(code) ON DELETE CASCADE,
    name         TEXT NOT NULL,
    rate         NUMERIC(10,4),
    sort_order   INTEGER       NOT NULL DEFAULT 0,
    updated_at   TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
    PRIMARY KEY (company_code, id)
);
CREATE INDEX IF NOT EXISTS idx_quarry_emp_company ON quarry_employees(company_code);

CREATE TABLE IF NOT EXISTS quarry_equipment (
    id           TEXT NOT NULL,
    company_code TEXT NOT NULL REFERENCES companies(code) ON DELETE CASCADE,
    name         TEXT NOT NULL,
    sort_order   INTEGER       NOT NULL DEFAULT 0,
    updated_at   TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
    PRIMARY KEY (company_code, id)
);
CREATE INDEX IF NOT EXISTS idx_quarry_equip_company ON quarry_equipment(company_code);

CREATE TABLE IF NOT EXISTS quarry_tasks (
    id           TEXT NOT NULL,
    company_code TEXT NOT NULL REFERENCES companies(code) ON DELETE CASCADE,
    name         TEXT NOT NULL,
    sort_order   INTEGER       NOT NULL DEFAULT 0,
    updated_at   TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
    PRIMARY KEY (company_code, id)
);
CREATE INDEX IF NOT EXISTS idx_quarry_task_company ON quarry_tasks(company_code);

-- Daily Tracking
CREATE TABLE IF NOT EXISTS quarry_daily_entries (
    id              TEXT NOT NULL,
    company_code    TEXT NOT NULL REFERENCES companies(code) ON DELETE CASCADE,
    date            DATE,
    location_id     TEXT,
    location_name   TEXT,
    employee_id     TEXT,
    employee_name   TEXT,
    equipment_id    TEXT,
    equipment_name  TEXT,
    task_id         TEXT,
    task_name       TEXT,
    hours           NUMERIC(14,4),
    rate            NUMERIC(14,4),
    fuel_gallons    NUMERIC(14,4),
    ppg             NUMERIC(14,4),
    labor_cost      NUMERIC(14,4),
    fuel_cost       NUMERIC(14,4),
    total_cost      NUMERIC(14,4),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (company_code, id)
);
CREATE INDEX IF NOT EXISTS idx_qd_company_date ON quarry_daily_entries(company_code, date);
CREATE INDEX IF NOT EXISTS idx_qd_company_loc  ON quarry_daily_entries(company_code, location_name);

-- Crushing Tracking
CREATE TABLE IF NOT EXISTS quarry_crushing_entries (
    id                 TEXT NOT NULL,
    company_code       TEXT NOT NULL REFERENCES companies(code) ON DELETE CASCADE,
    date               DATE,
    location_id        TEXT,
    location_name      TEXT,
    employee_id        TEXT,
    employee_name      TEXT,
    hourly_rate        NUMERIC(14,4),
    hours              NUMERIC(14,4),
    hours_crushing     NUMERIC(14,4),
    fuel_gallons       NUMERIC(14,4),
    fuel_cost          NUMERIC(14,4),
    loads_to_crusher   NUMERIC(14,4),
    tons_per_load      NUMERIC(14,4),
    comments           TEXT,
    total_payroll      NUMERIC(14,4),
    total_fuel         NUMERIC(14,4),
    estimated_tons     NUMERIC(14,4),
    tons_per_hour      NUMERIC(14,4),
    total_cost         NUMERIC(14,4),
    cost_per_ton       NUMERIC(14,4),
    updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (company_code, id)
);
CREATE INDEX IF NOT EXISTS idx_qc_company_date ON quarry_crushing_entries(company_code, date);
CREATE INDEX IF NOT EXISTS idx_qc_company_loc  ON quarry_crushing_entries(company_code, location_name);

-- Sales Tracking
CREATE TABLE IF NOT EXISTS quarry_sales_entries (
    id              TEXT NOT NULL,
    company_code    TEXT NOT NULL REFERENCES companies(code) ON DELETE CASCADE,
    date            DATE,
    location_id     TEXT,
    location_name   TEXT,
    employee_id     TEXT,
    employee_name   TEXT,
    customer_id     TEXT,
    customer_name   TEXT,
    product_id      TEXT,
    product_name    TEXT,
    tons            NUMERIC(14,4),
    price_per_ton   NUMERIC(14,4),
    payment         TEXT,
    total           NUMERIC(14,4),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (company_code, id)
);
CREATE INDEX IF NOT EXISTS idx_qs_company_date     ON quarry_sales_entries(company_code, date);
CREATE INDEX IF NOT EXISTS idx_qs_company_customer ON quarry_sales_entries(company_code, customer_name);
CREATE INDEX IF NOT EXISTS idx_qs_company_product  ON quarry_sales_entries(company_code, product_name);

-- ─────────────────────────────────────────────────
-- EMPLOYEES — is_supervisor flag for Timesheet supervisor dropdown
-- ─────────────────────────────────────────────────
ALTER TABLE employees ADD COLUMN IF NOT EXISTS is_supervisor BOOLEAN NOT NULL DEFAULT FALSE;
CREATE INDEX IF NOT EXISTS idx_employees_supervisor ON employees(company_code, is_supervisor)
  WHERE is_supervisor = TRUE;

-- ─────────────────────────────────────────────────
-- EMPLOYEES — is_driver flag for the Timesheet hauling question
-- ─────────────────────────────────────────────────
-- Marks a person whose hours are normally bought by a truck, not by a body on
-- the site. It does exactly ONE thing: it decides whether the Timesheet form
-- asks that person "was this a haul?" per job block. It never prices anything
-- and it never classifies a day on its own — the answer to the question does,
-- and it is stored on the entry (timesheet_entries.haul_type below).
--
-- That division of labour is the whole point. "Is this man a truck driver?" is
-- a fact about the person: stable, known to the office, and worth asking once.
-- "Were these particular hours a haul, and was it on the site or to and from
-- it?" is a fact about the WORK, changes leg by leg, and only the driver knows
-- it. Conflating the two is what made a driver's day unclassifiable.
--
-- Global, exactly like is_supervisor and for the same reason: a driver hauls
-- for turf, paving and kiewit alike, and those divisions keep separate roster
-- blobs. Flagging the person once in "Manage Users → Drivers" (divisions.html)
-- beats flagging them in three list blobs and having them disagree.
-- syncLists in api/lib/sync-normalized.js deliberately leaves this column out
-- of its UPDATE SET so a per-division blob sync can never clear it. The same
-- protection covers is_supervisor on the roster writes in api/employees.js:
-- PUT and POST move that flag only when the payload actually carries it, since
-- a division saving its employee list has no idea what it is set to.
ALTER TABLE employees ADD COLUMN IF NOT EXISTS is_driver BOOLEAN NOT NULL DEFAULT FALSE;
CREATE INDEX IF NOT EXISTS idx_employees_driver ON employees(company_code, is_driver)
  WHERE is_driver = TRUE;

-- ─────────────────────────────────────────────────
-- TIMESHEET ENTRIES
-- Field-employee time entries. Two row shapes share one table,
-- discriminated by entry_type:
--   'daily'    → day-of-work entry: division, job, start/end time, etc.
--   'time_off' → vacation/sick/etc., with time_off_type, date and how long the
--                day off was (time_off_hours; NULL reads as a full day).
--
-- Field users (divisionRoles.timesheet) own the create/edit path for
-- their own rows up through 'submitted'. Once submitted, only payroll
-- admins (divisionRoles.payroll) may edit or approve. This data is
-- INTENTIONALLY separate from daily_tracking.labor_hours and
-- dust_control_entries — payroll consumes timesheet_entries only.
-- ─────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS timesheet_entries (
    id                  BIGSERIAL PRIMARY KEY,
    company_code        TEXT          NOT NULL REFERENCES companies(code) ON DELETE CASCADE,
    user_id             INTEGER       NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    username            TEXT          NOT NULL,
    employee_id         INTEGER,                  -- optional FK to employees (filled in later)
    entry_type          TEXT          NOT NULL CHECK (entry_type IN ('daily','time_off')),
    work_date           DATE          NOT NULL,
    status              TEXT          NOT NULL DEFAULT 'draft'
                                       CHECK (status IN ('draft','submitted','approved')),

    -- Daily fields (nullable for time_off)
    division            TEXT,                     -- 'turf' | 'dust' | 'paving' | 'trucking' | 'quarry'
    job_id              TEXT,                     -- division-specific ID
    job_label           TEXT,                     -- denormalized at submit time so it never breaks
    start_time          TEXT,                     -- "HH:MM"
    end_time            TEXT,                     -- "HH:MM"
    computed_hours      NUMERIC(6,2),             -- server-computed from start_time/end_time
    travel_to_site_hours NUMERIC(6,2),            -- decimal hours spent driving to the job
    travel_to_shop_hours NUMERIC(6,2),            -- decimal hours spent driving back to the shop
    travel_hours        NUMERIC(6,2),             -- server-computed = travel_to_site_hours + travel_to_shop_hours
    lunch_break         BOOLEAN,
    operated_equipment  BOOLEAN,
    supervisor_id       INTEGER,                  -- references employees.id
    supervisor_name     TEXT,                     -- denormalized
    notes               TEXT,

    -- Time off fields (nullable for daily)
    time_off_type       TEXT          CHECK (time_off_type IN ('vacation','sick','jury_duty','bereavement','holiday')),
    -- time_off_hours is added below, with the other columns that postdate the
    -- initial release. How long the day off was; NULL reads as a full day.


    -- Workflow audit
    submitted_at        TIMESTAMPTZ,
    approved_at         TIMESTAMPTZ,
    approved_by_user_id INTEGER,
    approved_by_name    TEXT,

    created_at          TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
    updated_at          TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_ts_company_user_date ON timesheet_entries(company_code, user_id, work_date DESC);
CREATE INDEX IF NOT EXISTS idx_ts_company_status    ON timesheet_entries(company_code, status, work_date DESC);
CREATE INDEX IF NOT EXISTS idx_ts_company_div_job   ON timesheet_entries(company_code, division, job_id);

-- Travel-time columns (added after initial release). Idempotent so existing
-- deployments pick them up the next time run-schema executes.
--
-- Travel time is captured as two decimal-hour legs (to-site + to-shop) rather
-- than clock-time spans — that's how the field crew reports it ("2 hours to
-- the site, 2 hours back"). The earlier travel_start_time / travel_end_time
-- columns are dropped because no production data was ever written to them.
ALTER TABLE timesheet_entries DROP COLUMN IF EXISTS travel_start_time;
ALTER TABLE timesheet_entries DROP COLUMN IF EXISTS travel_end_time;
ALTER TABLE timesheet_entries ADD COLUMN IF NOT EXISTS travel_to_site_hours NUMERIC(6,2);
ALTER TABLE timesheet_entries ADD COLUMN IF NOT EXISTS travel_to_shop_hours NUMERIC(6,2);
ALTER TABLE timesheet_entries ADD COLUMN IF NOT EXISTS travel_hours         NUMERIC(6,2);

-- Haul daily fields (added after initial release). Captured on the timesheet
-- for the entries whose approval CAN post a Truck Tracking row — division
-- 'trucking', and division 'dust' on a customer job (not the EES activities,
-- which have their own columns below) — and carried into the matching Truck
-- Tracking columns (unit + description) on payroll approval. See
-- needsTruckTrackingRow in api/lib/truck-injected.js, which is the one place
-- that rule lives.
--
-- Asked at the entry level on purpose, even though a dust day is now routed per
-- HAUL: only the hauls billed off Other Billing reach Truck Tracking, and which
-- of the dust office's two grids a haul bills off is answered by the approving
-- supervisor, long after the driver has filled this in. The unit is wanted
-- either way — it also seeds each haul's Vehicle 1 on the dust grid.
-- Idempotent so existing deployments pick them up the next time run-schema
-- executes.
ALTER TABLE timesheet_entries ADD COLUMN IF NOT EXISTS truck_unit        TEXT;
ALTER TABLE timesheet_entries ADD COLUMN IF NOT EXISTS truck_description TEXT;

-- Hauling classification. Asked of roster-flagged drivers (employees.is_driver)
-- on the Timesheet, once per JOB BLOCK — which is already once per leg, because
-- timesheet.html posts one row per block and a driver splits a day the same way
-- anyone else does (MAX_JOB_BLOCKS = 6, split_group_id ties them together).
--
--   NULL      → not a haul. Ordinary work, priced and classified as it always
--               was. Every entry ever submitted before this existed, every
--               non-driver, and a driver who spent the day on a machine.
--   'on_site' → hauling within the job site. This IS covered work: on a
--               prevailing-wage job it stays prevailing.
--   'off_site'→ hauling to and from the site. The man never worked the site,
--               so these hours are standard rate even on a prevailing job.
--
-- Two things read it, and they are deliberately different:
--
--   PAYROLL HOURS. api/lib/payroll-metrics.js sends 'off_site' work hours to
--   standard instead of prevailing. This is the ONLY level at which that can be
--   fixed: the prevailing-hours report counts SUBMITTED entries too, and a
--   submitted entry has no cost-tracking rows yet, so a per-cost-row flag would
--   never reach it. Hours themselves are untouched — the driver is still owed
--   the full day and payroll still balances against it.
--
--   JOB COST. insertSplitRows in api/timesheet-entries.js prices any haul row
--   at 0 and stamps daily_tracking.field_type, because the driver's cost is
--   already inside the truck's hourly rate. Hours still post so the row reads
--   honestly; only the money is suppressed.
--
-- The CHECK deliberately admits NULL rather than defaulting to a string: "not a
-- haul" is the overwhelming majority and the absence of an answer, not an
-- answer. Nothing downstream may treat NULL as anything but ordinary work.
-- Drop-then-add rather than a DO block guarding for duplicate_object: Postgres
-- has no ADD CONSTRAINT IF NOT EXISTS, and scripts/run-schema.js splits this
-- file on semicolons, which would shred a DO $$ ... $$ body into fragments that
-- do not parse. Two plain statements are idempotent in sequence and survive
-- that splitter.
ALTER TABLE timesheet_entries ADD COLUMN IF NOT EXISTS haul_type TEXT;
ALTER TABLE timesheet_entries DROP CONSTRAINT IF EXISTS timesheet_entries_haul_type_check;
ALTER TABLE timesheet_entries ADD CONSTRAINT timesheet_entries_haul_type_check
  CHECK (haul_type IS NULL OR haul_type IN ('on_site','off_site'));

CREATE INDEX IF NOT EXISTS idx_ts_haul_type
  ON timesheet_entries(company_code, haul_type)
  WHERE haul_type IS NOT NULL;

-- ─────────────────────────────────────────────────
-- TIMESHEET ENTRIES — haul_hours
-- ─────────────────────────────────────────────────
-- How many of the day's WORK hours the truck actually bought.
--
-- haul_type answers "was this day a haul?", and for a long time that was the
-- whole answer: every work hour on a haul day was priced at $0 (the driver is
-- already inside the truck's hourly rate) and, on an off-site haul, paid at the
-- standard rate even on a prevailing-wage job.
--
-- A driver who hauls to the site and then GETS OUT AND WORKS IT breaks that.
-- The hours he spent in the truck are bought by the truck; the hours he spent
-- on the site are not — the job owes him for those, at the prevailing rate if
-- the job carries one. He is supposed to file the two halves as separate job
-- blocks on his timesheet, but plenty of days arrive as one block and payroll
-- is where that gets caught. The split modal is what separates them: each row
-- says whether the truck was on it, and the hours of the rows that were get
-- summed here.
--
--   NULL → not split yet, or an entry from before this column existed. Read as
--          "the whole day", which is exactly how it behaved before, so no
--          approved fortnight changes its numbers on deploy.
--   0    → split, and none of it was hauled.
--   n    → n work hours were the haul; computed_hours - n were worked on site.
--
-- Written at approval and re-written on a resplit; cleared on un-approve, so it
-- can never outlive the split it describes. Travel is not counted here — travel
-- is already standard-rate on its own rule, and counting it twice would let
-- prevailing + standard stop adding up to the hours the man is owed.
ALTER TABLE timesheet_entries ADD COLUMN IF NOT EXISTS haul_hours NUMERIC(6,2);

-- ─────────────────────────────────────────────────
-- TIMESHEET ENTRIES — haul_off_site_hours
-- ─────────────────────────────────────────────────
-- Of the hours above, how many were hauled TO OR FROM the site.
--
-- haul_hours says how many of the day's work hours the man spent in the truck.
-- That is one question; "how many of them lose the prevailing premium" is a
-- different one, and for a long time haul_type answered it for the whole day —
-- on-site hauling is ordinary covered work and keeps the premium, hauling to
-- and from the site is not and does not.
--
-- A day can hold both. A driver who runs to the job and then hauls inside the
-- fence did both kinds in one block, and the entry carries ONE haul_type, so
-- the day-level answer has to pick the one with consequences: off-site. Without
-- this column the whole of haul_hours then read as off-site and the on-site
-- legs lost a premium they are owed — or, if haul_hours were narrowed to the
-- off-site legs instead, the truck-hours figure every report reads would
-- undercount the time he actually spent driving. One column cannot be both
-- answers, so there are two.
--
--   NULL → not split yet, or an entry from before this column existed. On an
--          off-site day read as haul_hours (every such day holds one kind of
--          haul, so the two figures are the same); on any other day read as 0.
--          No approved fortnight changes its numbers on deploy.
--   0    → split, and none of it was hauled off site.
--   n    → n of the haul_hours were to or from the site and pay at the standard
--          rate; the rest were on it and keep the prevailing premium.
--
-- Always <= haul_hours, and written, re-written and cleared in exactly the same
-- places, so the two can never describe different splits. Travel is left out of
-- both, for the same reason.
ALTER TABLE timesheet_entries ADD COLUMN IF NOT EXISTS haul_off_site_hours NUMERIC(6,2);

-- ─────────────────────────────────────────────────
-- TIMESHEET ENTRIES — time_off_hours
-- ─────────────────────────────────────────────────
-- HOW LONG THE DAY OFF WAS. Half days happen — a man takes the morning for an
-- appointment and works the afternoon, or leaves at noon — and until this
-- column existed payroll had nowhere to say so: a time_off row carried a date
-- and a type and not one hours column, so every approved day off paid a flat
-- eight. The half day was paid as a whole one, or kept out of the system and
-- remembered by hand.
--
-- Decimal hours, the way the travel legs are collected, because that is how the
-- office already talks about a part-day ("four hours", "he took two").
--
--   NULL → nobody said, or an entry from before this column existed. Reads as a
--          FULL DAY — the eight hours it has always paid. This is what keeps
--          every fortnight approved before this deploy reporting the hours it
--          always did, and it is why the column has no DEFAULT: a default would
--          write 8 onto new rows and leave the old ones indistinguishable from
--          them, so nothing could ever tell "nobody said" from "somebody said
--          eight". Same rule, and the same reason, as haul_off_site_hours above.
--   0    → an UNPAID day off. Somebody answered, and the answer was none — it
--          is not the same fact as NULL and must never be folded into it.
--   n    → n paid hours for the day.
--
-- Only ever paid on an APPROVED entry, exactly as approvedHours is: a request
-- still sitting with a supervisor is owed nothing yet, whatever hours it asks
-- for. See PAID_LEAVE_HOURS / timeOffPayHours in api/lib/payroll-metrics.js,
-- which is the one place that rule lives, and its mirror in payroll.html.
--
-- Paid, and never worked: these hours reach no week's forty and no prevailing
-- split. See the paid-leave section in api/lib/payroll-metrics.js.
ALTER TABLE timesheet_entries ADD COLUMN IF NOT EXISTS time_off_hours NUMERIC(6,2);

-- ─────────────────────────────────────────────────
-- DAILY TRACKING — is_haul
-- ─────────────────────────────────────────────────
-- "Did the truck buy this row's labour?" — the approver's own answer, in the
-- three states the question actually has.
--
--   TRUE  → he was in the truck. The row posts a $0 labour rate: his wage is
--           already inside the truck's hourly cost.
--   FALSE → he was out of it and working. Never a haul, whatever is on the row,
--           however many times anything re-reads it.
--   NULL  → NOBODY SAID. The truck on the row decides, which is what lets a
--           genuinely stale row still self-heal.
--
-- Nullable on purpose. It was first written as `haul_exempt BOOLEAN NOT NULL`,
-- which can only say "not a haul" or "nothing said" — "it IS a haul" then had
-- to be inferred from the 'Haul — …' stamp in field_type, so two columns
-- carried one answer, could contradict each other, and every reader had to be
-- told which won. One nullable column holds all three states outright and needs
-- no precedence rule at all.
--
-- The stamp stays, doing only what it is actually read for: the cost grids
-- display it, and the division pages subtract stamped hours from their
-- crew-size and units-per-man-hour denominators. It is also the only record a
-- row approved BEFORE this column existed carries, so storedHaulAnswer falls
-- back to it when is_haul is null — without that, every historic haul row would
-- read as "nobody said" and be re-derived from a truck many of them never named.
--
-- Only ever set from the split modal's per-row Haul tick, and only on rows this
-- app injected (timesheet_entry_id IS NOT NULL).
ALTER TABLE daily_tracking ADD COLUMN IF NOT EXISTS is_haul BOOLEAN;

-- EES-only daily fields. Captured on the timesheet only when the division is
-- 'dust' AND the job is one of the two standing EES activities (job_id
-- 'ees:preloading' / 'ees:washing' — see api/timesheet-jobs.js), and carried
-- straight into the Dust division's "EES Other" tab on payroll approval. The
-- tab displays these verbatim, so the timesheet is their only source of truth.
ALTER TABLE timesheet_entries ADD COLUMN IF NOT EXISTS ees_unit       TEXT;
ALTER TABLE timesheet_entries ADD COLUMN IF NOT EXISTS ees_customer   TEXT;
ALTER TABLE timesheet_entries ADD COLUMN IF NOT EXISTS ees_location   TEXT;
ALTER TABLE timesheet_entries ADD COLUMN IF NOT EXISTS ees_name       TEXT;
ALTER TABLE timesheet_entries ADD COLUMN IF NOT EXISTS ees_job_number TEXT;
ALTER TABLE timesheet_entries ADD COLUMN IF NOT EXISTS ees_billing    TEXT;

-- Split-day tagging. A field worker who spends one day on two jobs submits ONE
-- form on timesheet.html and the page posts one row per job — same date,
-- supervisor and notes, each with its own job, clock and equipment answer — so
-- payroll reviews and approves them exactly as if they had been submitted
-- separately. These three columns are the only thing tying them back together:
-- a shared group id (minted client-side, one per submission) plus this row's
-- 1-based position and the size of the group, which is what lets both
-- timesheet.html and payroll.html show a "Split 1/2" marker.
--
-- Nothing downstream branches on them: approval, injection, editing and
-- deletion all treat a split row as an ordinary entry. NULL group id = not a
-- split, which is every entry submitted before this existed.
ALTER TABLE timesheet_entries ADD COLUMN IF NOT EXISTS split_group_id TEXT;
ALTER TABLE timesheet_entries ADD COLUMN IF NOT EXISTS split_index    SMALLINT;
ALTER TABLE timesheet_entries ADD COLUMN IF NOT EXISTS split_count    SMALLINT;

CREATE INDEX IF NOT EXISTS idx_ts_split_group ON timesheet_entries(company_code, split_group_id);

-- ─────────────────────────────────────────────────
-- TIMESHEET → DAILY TRACKING bridge
-- daily_tracking.timesheet_entry_id links a cost-tracking row back to the
-- payroll approval that produced it. NULL = manually entered in the
-- division cost tab (legacy path, fully editable). NOT NULL = auto-injected
-- on payroll approval and managed exclusively from payroll.html.
-- ON DELETE SET NULL keeps the historical cost row if a timesheet entry is
-- later deleted; the row becomes a manual row at that point.
-- Defined AFTER the timesheet_entries CREATE TABLE so a fresh-DB run-schema
-- has a target for the FK.
-- ─────────────────────────────────────────────────
ALTER TABLE daily_tracking
  ADD COLUMN IF NOT EXISTS timesheet_entry_id BIGINT
    REFERENCES timesheet_entries(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_dt_ts_entry
  ON daily_tracking(timesheet_entry_id)
  WHERE timesheet_entry_id IS NOT NULL;

-- ─────────────────────────────────────────────────
-- TIMESHEET AUDIT LOG
-- One row per state-changing action on timesheet_entries.
-- ─────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS timesheet_audit_log (
    id            BIGSERIAL PRIMARY KEY,
    company_code  TEXT          NOT NULL REFERENCES companies(code) ON DELETE CASCADE,
    entry_id      BIGINT        NOT NULL,
    action        TEXT          NOT NULL CHECK (action IN ('INSERT','UPDATE','SUBMIT','APPROVE','ADMIN_EDIT','DELETE')),
    user_id       INTEGER,
    username      TEXT,
    changes       JSONB,
    snapshot      JSONB,
    created_at    TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_ts_audit_company    ON timesheet_audit_log(company_code, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_ts_audit_entry      ON timesheet_audit_log(entry_id, created_at DESC);

-- ── PRECODE — a split PROPOSED, not approved ──────────────────────────────
-- A coder writing cost codes onto a submitted entry is a state-changing action
-- and belongs in this log like every other one. It gets its OWN verb rather
-- than riding on 'UPDATE' because that distinction is the entire point of
-- splitting coding from approving: the record has to say which of the two
-- happened and who did it. Folded into 'UPDATE' a proposal would be
-- indistinguishable from payroll editing somebody's day.
--
-- The CHECK must be widened BEFORE any precode can be written: writeAudit in
-- api/timesheet-entries.js swallows its own failures on purpose (an audit must
-- never fail the action it records), so a constraint violation here would not
-- surface as an error — it would surface as a proposal with no trail at all,
-- which is the one thing this feature cannot afford.
--
-- Drop-then-add rather than a DO block, for the reason the haul_type CHECK
-- below gives: scripts/run-schema.js splits this file on semicolons and would
-- shred a DO $$ ... $$ body into fragments that do not parse. Two plain
-- statements are idempotent in sequence and survive that splitter.
--
-- SEND joins it for the same reason: a coder handing a day to an approver
-- re-points who approves it, and that has to be on the record under its own
-- name rather than as an anonymous change to the supervisor column.
ALTER TABLE timesheet_audit_log DROP CONSTRAINT IF EXISTS timesheet_audit_log_action_check;
ALTER TABLE timesheet_audit_log ADD CONSTRAINT timesheet_audit_log_action_check
  CHECK (action IN ('INSERT','UPDATE','SUBMIT','APPROVE','ADMIN_EDIT','DELETE','PRECODE','SEND'));

-- ─────────────────────────────────────────────────
-- FUEL SUBMISSIONS
-- One row per fill-up, reported from the field on fuel.html and reviewed
-- in Fuel Admin (fuel-admin.html). Same two-sided shape as
-- timesheet_entries → payroll: users holding divisionRoles.fuel own the
-- create/edit path for their own rows up through 'submitted', and from
-- there only divisionRoles.fuel_admin may edit or approve.
--
-- Every reported field is nullable except work_date. That is deliberate:
-- the FORM requires all thirteen, and the API enforces all thirteen at
-- SUBMIT, but a draft is explicitly a half-finished thing — a worker who
-- walks away mid-entry should keep what they typed rather than be refused
-- by a NOT NULL. Nothing incomplete can reach Fuel Admin, because nothing
-- reaches Fuel Admin without passing through submit.
--
-- The two meter readings are the exception worth naming: 0 is a REAL
-- answer there ("0 if not Force Fuel"), not an empty one, so nothing in
-- this system may treat 0 as missing.
--
-- gallons is DERIVED whenever the meters describe a fill (ending above
-- beginning) — on a Force Fuel tank the meter is the gallons counter, so
-- the difference is the fill and the API recomputes it on every write.
-- It stays a reported value for a card purchase (meters at 0) and for a
-- rolled-over meter, where the difference means nothing. Stored rather
-- than computed on read so a later correction to a meter reading cannot
-- silently restate what an already-approved row was approved for.
-- ─────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS fuel_submissions (
    id                  BIGSERIAL PRIMARY KEY,
    company_code        TEXT          NOT NULL REFERENCES companies(code) ON DELETE CASCADE,
    user_id             INTEGER       NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    username            TEXT          NOT NULL,
    status              TEXT          NOT NULL DEFAULT 'draft'
                                       CHECK (status IN ('draft','submitted','approved')),

    -- Where this fill-up has got to in the SECOND review. status is the
    -- approval workflow — draft, submitted, approved — run daily by the
    -- manager checking what the field sent. balance_status is a separate
    -- axis, run monthly by whoever reconciles against the fuel accounts:
    -- every approved fill-up starts 'pending' and becomes 'balanced' when it
    -- has been accounted for on a statement, or 'issue' when it hasn't.
    --
    -- Deliberately NOT a fourth value of status. A fill-up is approved OR
    -- not, and separately balanced OR not; folding them into one column
    -- would make "approved but not yet balanced" unsayable, which is the
    -- state most of a month sits in.
    balance_status      TEXT          NOT NULL DEFAULT 'pending',
    balance_note        TEXT,
    balanced_at         TIMESTAMPTZ,
    balanced_by_user_id INTEGER,
    balanced_by_name    TEXT,

    work_date           DATE          NOT NULL,
    employee_username   TEXT,
    fuel_card           TEXT,
    fuel_type           TEXT,
    gallons             NUMERIC(10,2),
    mileage             NUMERIC(12,1),
    truck_number        INTEGER,
    beginning_meter     NUMERIC(12,1),
    ending_meter        NUMERIC(12,1),
    fueling_site        TEXT,
    city_fueled         TEXT,
    state               TEXT,
    tank_number         INTEGER,

    submitted_at        TIMESTAMPTZ,
    approved_at         TIMESTAMPTZ,
    approved_by_user_id INTEGER,
    approved_by_name    TEXT,

    created_at          TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
    updated_at          TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_fuel_company_user_date ON fuel_submissions(company_code, user_id, work_date DESC);
CREATE INDEX IF NOT EXISTS idx_fuel_company_status    ON fuel_submissions(company_code, status, work_date DESC);
CREATE INDEX IF NOT EXISTS idx_fuel_company_employee  ON fuel_submissions(company_code, employee_username, work_date DESC);

-- Balancing columns (added after initial release). Idempotent so existing
-- deployments pick them up the next time run-schema executes. Every fill-up
-- already in the table becomes 'pending', which is the truthful answer for
-- work that predates anyone balancing it.
--
-- The CHECK is added by name rather than inline on the column above so that
-- the drop-then-add pair below stays idempotent — an inline check would be
-- auto-named and this would leave a second, identical constraint beside it.
ALTER TABLE fuel_submissions ADD COLUMN IF NOT EXISTS balance_status      TEXT NOT NULL DEFAULT 'pending';
ALTER TABLE fuel_submissions ADD COLUMN IF NOT EXISTS balance_note        TEXT;
ALTER TABLE fuel_submissions ADD COLUMN IF NOT EXISTS balanced_at         TIMESTAMPTZ;
ALTER TABLE fuel_submissions ADD COLUMN IF NOT EXISTS balanced_by_user_id INTEGER;
ALTER TABLE fuel_submissions ADD COLUMN IF NOT EXISTS balanced_by_name    TEXT;

ALTER TABLE fuel_submissions DROP CONSTRAINT IF EXISTS fuel_balance_status_check;
ALTER TABLE fuel_submissions ADD  CONSTRAINT fuel_balance_status_check
  CHECK (balance_status IN ('pending','balanced','issue'));

CREATE INDEX IF NOT EXISTS idx_fuel_company_balance
  ON fuel_submissions(company_code, balance_status, work_date DESC);

-- Which import run put this row here. NULL for everything the field crew
-- typed in, which is the normal case and stays the normal case — this exists
-- for backfill: a month already recorded in a spreadsheet before the form
-- existed, loaded in one go rather than re-keyed a fill-up at a time.
--
-- Stamped so an import is UNDOABLE. Without it, discovering the wrong file
-- was loaded means finding two hundred rows by hand among the ones the field
-- really did send, and telling them apart by eye afterwards is exactly the
-- kind of judgement nobody should have to make about fuel records.
ALTER TABLE fuel_submissions ADD COLUMN IF NOT EXISTS import_batch TEXT;

CREATE INDEX IF NOT EXISTS idx_fuel_company_import
  ON fuel_submissions(company_code, import_batch) WHERE import_batch IS NOT NULL;

-- ─────────────────────────────────────────────────
-- FUEL AUDIT LOG
-- One row per state-changing action on fuel_submissions. Same shape and
-- same purpose as timesheet_audit_log: what changed, who changed it, and
-- the full post-change snapshot, so an approved fill-up can always be
-- traced back to what the field originally reported.
-- ─────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS fuel_audit_log (
    id            BIGSERIAL PRIMARY KEY,
    company_code  TEXT          NOT NULL REFERENCES companies(code) ON DELETE CASCADE,
    entry_id      BIGINT        NOT NULL,
    action        TEXT          NOT NULL,
    user_id       INTEGER,
    username      TEXT,
    changes       JSONB,
    snapshot      JSONB,
    created_at    TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

-- Named rather than inline so adding an action later is a drop-and-add pair
-- that stays idempotent. BALANCE arrived with the second review stage;
-- IMPORT and IMPORT_UNDO with the backfill loader.
ALTER TABLE fuel_audit_log DROP CONSTRAINT IF EXISTS fuel_audit_log_action_check;
ALTER TABLE fuel_audit_log ADD  CONSTRAINT fuel_audit_log_action_check
  CHECK (action IN ('INSERT','UPDATE','SUBMIT','APPROVE','UNAPPROVE','ADMIN_EDIT','DELETE','BALANCE',
                    'IMPORT','IMPORT_UNDO'));

CREATE INDEX IF NOT EXISTS idx_fuel_audit_company ON fuel_audit_log(company_code, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_fuel_audit_entry   ON fuel_audit_log(entry_id, created_at DESC);

-- ─────────────────────────────────────────────────
-- FUEL VEHICLES
-- The truck roster behind Fuel Admin's Vehicles tab, and what makes the
-- monthly fuel report reportable: a fuel_submissions row carries a truck
-- NUMBER, and IFTA wants a VIN, a licence year and make, and the sticker
-- the vehicle is running under. truck_number is the join between the two,
-- which is why it is required here even though it is the one field the
-- office doesn't think of as vehicle detail — a vehicle with no truck
-- number can never be matched to the fuel bought for it.
--
-- Unique per company on truck_number for the same reason: two rows for
-- one truck would double every gallon it burned in the by-vehicle totals.
-- The number is reused when a truck is replaced, so the row is EDITED
-- rather than duplicated, and `active` retires one without deleting the
-- history that points at it.
--
-- ifta is the flag that decides whether a vehicle's fuel belongs in the
-- IFTA purchase totals at all. Off-road equipment burns dyed fuel that is
-- not highway-taxable, and rolling it into a filing overstates the credit.
-- ─────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS fuel_vehicles (
    id            BIGSERIAL PRIMARY KEY,
    company_code  TEXT          NOT NULL REFERENCES companies(code) ON DELETE CASCADE,
    truck_number  INTEGER       NOT NULL,
    vin           TEXT,
    model_year    INTEGER,
    make          TEXT,
    ifta          BOOLEAN       NOT NULL DEFAULT FALSE,
    ifta_sticker  TEXT,
    active        BOOLEAN       NOT NULL DEFAULT TRUE,
    notes         TEXT,
    created_at    TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
    updated_at    TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_fuel_vehicle_truck
  ON fuel_vehicles(company_code, truck_number);

-- What each fuel account calls this vehicle, as {"Guttman":"5894","Wex":"PT 4805"}.
--
-- The accounts name vehicles in their own namespaces: an entry says truck 635,
-- Guttman's export says 5894, Wex's says PT 4805, and nothing in either file
-- joins them — Wex's VIN column ships blank. So the correspondence has to be
-- recorded once per vehicle, and this is where.
--
-- Deliberately keyed on the ACCOUNT rather than on a card number. A card gets
-- moved between vehicles; the vehicle the account has on file does not change
-- when it does. Mapping the card instead would silently re-attribute every
-- fill the moment one was swapped, which is the discrepancy this is supposed
-- to catch rather than absorb.
ALTER TABLE fuel_vehicles ADD COLUMN IF NOT EXISTS account_refs JSONB;

-- ─────────────────────────────────────────────────
-- FUEL STATEMENT MATCHES
-- One saved reconciliation: an account's statement for a period, lined up
-- against what the field reported. Saving it turns the match from a
-- throwaway screen into a record — a half-worked month can be picked back
-- up, and a truck that comes up short every month stops looking like
-- twelve unrelated one-offs.
--
-- Unique per company, account and period: re-running a month REPLACES its
-- saved match rather than stacking a second one beside it, because two
-- saved matches for one month would each look authoritative.
-- ─────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS fuel_statement_matches (
    id                     BIGSERIAL PRIMARY KEY,
    company_code           TEXT        NOT NULL REFERENCES companies(code) ON DELETE CASCADE,
    account                TEXT        NOT NULL,
    period_start           DATE        NOT NULL,
    period_end             DATE        NOT NULL,
    period_month           TEXT,
    ours_total             NUMERIC(12,2),
    statement_total        NUMERIC(12,2),
    difference             NUMERIC(12,2),
    truck_count            INTEGER,
    matched_count          INTEGER,
    variance_count         INTEGER,
    not_in_ours_count      INTEGER,
    not_on_statement_count INTEGER,
    source_note            TEXT,
    created_by_user_id     INTEGER,
    created_by_name        TEXT,
    updated_by_user_id     INTEGER,
    updated_by_name        TEXT,
    created_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at             TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Who last re-matched a month, kept apart from who first reconciled it.
-- Overwriting created_by on a re-save destroyed the record of the person
-- who actually signed the month off — the same mistake the line-level
-- resolved_by is careful not to make.
ALTER TABLE fuel_statement_matches ADD COLUMN IF NOT EXISTS updated_by_user_id INTEGER;
ALTER TABLE fuel_statement_matches ADD COLUMN IF NOT EXISTS updated_by_name    TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_fuel_match_period
  ON fuel_statement_matches(company_code, account, period_start, period_end);
CREATE INDEX IF NOT EXISTS idx_fuel_match_company
  ON fuel_statement_matches(company_code, period_end DESC);

-- ─────────────────────────────────────────────────
-- FUEL STATEMENT LINES
-- One truck within a saved match. Kept as rows rather than a blob on the
-- match because the whole point of saving is the question "how has THIS
-- truck behaved over the last few months", and that is a GROUP BY over
-- this table rather than a scan of every stored document.
--
-- resolved / resolution_note are what let a month be worked through over
-- more than one sitting: a truck that has been chased down stays ticked,
-- and survives the month being re-matched after the underlying entries
-- are corrected.
-- ─────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS fuel_statement_lines (
    id              BIGSERIAL PRIMARY KEY,
    match_id        BIGINT      NOT NULL REFERENCES fuel_statement_matches(id) ON DELETE CASCADE,
    company_code    TEXT        NOT NULL REFERENCES companies(code) ON DELETE CASCADE,
    truck_number    INTEGER,
    ours            NUMERIC(12,2),
    statement       NUMERIC(12,2),
    difference      NUMERIC(12,2),
    fills           INTEGER,
    verdict         TEXT        NOT NULL
                                CHECK (verdict IN ('match','variance','not-in-ours','not-on-statement')),
    resolved        BOOLEAN     NOT NULL DEFAULT FALSE,
    resolution_note TEXT,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_fuel_line_match ON fuel_statement_lines(match_id);
CREATE INDEX IF NOT EXISTS idx_fuel_line_truck ON fuel_statement_lines(company_code, truck_number);

-- Who ticked a truck off, and when. Added after the first release of the
-- balancing work: a tick is a claim that somebody chased a discrepancy
-- down, and a claim with no name on it is worth less than one with.
ALTER TABLE fuel_statement_lines ADD COLUMN IF NOT EXISTS resolved_by_user_id INTEGER;
ALTER TABLE fuel_statement_lines ADD COLUMN IF NOT EXISTS resolved_by_name    TEXT;
ALTER TABLE fuel_statement_lines ADD COLUMN IF NOT EXISTS resolved_at         TIMESTAMPTZ;

-- ─────────────────────────────────────────────────
-- FUEL MATCH AUDIT LOG
-- One row per state change to a saved reconciliation. Separate from
-- fuel_audit_log because that table is keyed on a fuel_submissions id and
-- this one is keyed on a match — the two describe different objects and
-- sharing a column would mean neither could be joined.
--
-- match_id carries no foreign key ON PURPOSE. The single most important
-- thing this records is a match being DELETED, and a cascade would remove
-- that record along with the match it describes.
--
-- The period is denormalised onto each row for the same reason: after a
-- deletion there is nothing left to join to, and "somebody removed a saved
-- match" is useless without knowing which month went with it.
-- ─────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS fuel_match_audit_log (
    id            BIGSERIAL   PRIMARY KEY,
    company_code  TEXT        NOT NULL REFERENCES companies(code) ON DELETE CASCADE,
    match_id      BIGINT      NOT NULL,
    account       TEXT,
    period_start  DATE,
    period_end    DATE,
    action        TEXT        NOT NULL,
    user_id       INTEGER,
    username      TEXT,
    changes       JSONB,
    snapshot      JSONB,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE fuel_match_audit_log DROP CONSTRAINT IF EXISTS fuel_match_audit_action_check;
ALTER TABLE fuel_match_audit_log ADD  CONSTRAINT fuel_match_audit_action_check
  CHECK (action IN ('SAVE','RESAVE','TICK','DELETE'));

CREATE INDEX IF NOT EXISTS idx_fuel_match_audit_company ON fuel_match_audit_log(company_code, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_fuel_match_audit_match   ON fuel_match_audit_log(match_id, created_at DESC);

-- ─────────────────────────────────────────────────
-- REPORT RECIPIENT GROUPS
-- Saved email distribution lists for the "Email Report" button on
-- the Executive, Turf, and Paving reports. Company-scoped (visible
-- to every user in the company). project_id is optional — when set,
-- the group floats to the top of the modal when emailing that
-- project's report. report_type is optional — when set, the group
-- only appears for that report variant.
-- ─────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS report_recipient_groups (
    id            BIGSERIAL PRIMARY KEY,
    company_code  TEXT          NOT NULL REFERENCES companies(code) ON DELETE CASCADE,
    name          TEXT          NOT NULL,
    emails        JSONB         NOT NULL DEFAULT '[]'::jsonb,
    project_id    TEXT,
    report_type   TEXT,
    created_by    INTEGER,
    created_by_username TEXT,
    created_at    TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
    updated_at    TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_rrg_company         ON report_recipient_groups(company_code, name);
CREATE INDEX IF NOT EXISTS idx_rrg_company_project ON report_recipient_groups(company_code, project_id);

-- ─────────────────────────────────────────────────
-- REPORT SCHEDULES (Manage Users → Auto Reports)
-- A report that goes out on its own: which report, for which job (or every
-- active job, one email each), how often and at what time on the office
-- clock, and to which saved recipient groups. api/cron/report-schedules.js
-- picks up the ones whose next_run_at has come, builds each report the way
-- its Email button does, and sends it.
--
-- run_as_user_id is the admin who last saved the schedule. The report is
-- built with that account's access, checked again at every send — so taking
-- a division away from somebody also stops the reports they scheduled from
-- it, rather than leaving a schedule as a way around Manage Users.
--
-- claimed_at (and claim_token, whose claim it is) marks a schedule a run is
-- working on, so two runs never send the same report at once. A claim older
-- than fifteen minutes belongs to a run that died, and is free to take.
-- ─────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS report_schedules (
    id                  BIGSERIAL PRIMARY KEY,
    company_code        TEXT        NOT NULL REFERENCES companies(code) ON DELETE CASCADE,
    report_type         TEXT        NOT NULL,
    division            TEXT        NOT NULL,
    project_id          TEXT,
    project_name        TEXT,
    options             JSONB       NOT NULL DEFAULT '{}'::jsonb,
    frequency           TEXT        NOT NULL,
    days_of_week        JSONB,
    day_of_month        INTEGER,
    send_time           TEXT        NOT NULL,
    timezone            TEXT        NOT NULL DEFAULT 'America/New_York',
    group_ids           JSONB       NOT NULL DEFAULT '[]'::jsonb,
    subject             TEXT,
    note                TEXT,
    attach_pdf          BOOLEAN     NOT NULL DEFAULT TRUE,
    enabled             BOOLEAN     NOT NULL DEFAULT TRUE,
    run_as_user_id      INTEGER     NOT NULL,
    run_as_username     TEXT,
    next_run_at         TIMESTAMPTZ,
    claimed_at          TIMESTAMPTZ,
    claim_token         TEXT,
    last_run_at         TIMESTAMPTZ,
    last_status         TEXT,
    last_message        TEXT,
    created_by          INTEGER,
    created_by_username TEXT,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_report_schedules_company ON report_schedules(company_code, division);
CREATE INDEX IF NOT EXISTS idx_report_schedules_due     ON report_schedules(next_run_at) WHERE enabled;

-- Added after the table first shipped to a preview database.
ALTER TABLE report_schedules ADD COLUMN IF NOT EXISTS claim_token TEXT;

-- A run that runs out of time (or is saved over mid-send) hands the rest of
-- its occurrence to the next five-minute pass: next_run_at goes back to the
-- occurrence, resume_state holds what earlier passes sent ({ done: job ids,
-- sent, attempted, problems, passes }) so they are not sent twice, and
-- resume_count caps how many passes one occurrence may take. Both are cleared
-- when the occurrence is finished.
ALTER TABLE report_schedules ADD COLUMN IF NOT EXISTS resume_state JSONB;
ALTER TABLE report_schedules ADD COLUMN IF NOT EXISTS resume_count INTEGER NOT NULL DEFAULT 0;

-- A one-email-per-job report (project_id '*') sent for the jobs picked here
-- rather than every job marked In Progress: [{ "id": "…", "name": "…" }],
-- the name kept for the list. NULL means every In Progress job.
ALTER TABLE report_schedules ADD COLUMN IF NOT EXISTS picked_jobs JSONB;

-- One row per send attempt, scheduled or "Send now". The schedule row keeps
-- only the latest outcome; this is what answers "did Monday's go out?" a
-- week later. Pruned after 180 days by the cron.
CREATE TABLE IF NOT EXISTS report_schedule_runs (
    id                  BIGSERIAL PRIMARY KEY,
    schedule_id         BIGINT      NOT NULL REFERENCES report_schedules(id) ON DELETE CASCADE,
    company_code        TEXT        NOT NULL,
    run_kind            TEXT        NOT NULL,
    status              TEXT        NOT NULL,
    sent_count          INTEGER     NOT NULL DEFAULT 0,
    total_count         INTEGER     NOT NULL DEFAULT 0,
    recipient_count     INTEGER     NOT NULL DEFAULT 0,
    message             TEXT,
    triggered_by        TEXT,
    started_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    finished_at         TIMESTAMPTZ,
    report_type         TEXT,
    division            TEXT,
    project_id          TEXT,
    project_name        TEXT
);

-- What each run sent, as it was sent: the schedule may be pointed at another
-- job or report since, and the history must not be relabelled with it.
ALTER TABLE report_schedule_runs ADD COLUMN IF NOT EXISTS report_type  TEXT;
ALTER TABLE report_schedule_runs ADD COLUMN IF NOT EXISTS division     TEXT;
ALTER TABLE report_schedule_runs ADD COLUMN IF NOT EXISTS project_id   TEXT;
ALTER TABLE report_schedule_runs ADD COLUMN IF NOT EXISTS project_name TEXT;

CREATE INDEX IF NOT EXISTS idx_report_schedule_runs_company  ON report_schedule_runs(company_code, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_report_schedule_runs_schedule ON report_schedule_runs(schedule_id, started_at DESC);

-- ─────────────────────────────────────────────────
-- JOB DOCUMENT VAULT
-- Per-project document storage. File BYTES live in object storage;
-- these tables hold only metadata, the folder tree, and the audit trail.
--
-- project_id is a plain TEXT column with NO foreign key, exactly like
-- purchase_orders.project_id: each division keeps its own project list
-- (turf in `projects` + fct_projects, paving in fct_paving_projects,
-- kiewit in fct_kiewit_projects), so a single FK could only ever be
-- valid for turf. A NULL project_id means the row belongs to the
-- division-level General / Non-Job area rather than to any job.
-- ─────────────────────────────────────────────────

-- Folder tree. parent_id self-reference gives unlimited nesting.
-- kind: 'fixed'     — the six standard job folders, created with the project
--       'cost_code' — generated from the job's bid items, labelled from the
--                     cost-code master list
--       'user'      — anything a user added by hand
CREATE TABLE IF NOT EXISTS project_folders (
    id           TEXT PRIMARY KEY,
    company_code TEXT        NOT NULL REFERENCES companies(code) ON DELETE CASCADE,
    division     TEXT        NOT NULL DEFAULT 'turf',
    project_id   TEXT,
    parent_id    TEXT        REFERENCES project_folders(id) ON DELETE CASCADE,
    name         TEXT        NOT NULL,
    kind         TEXT        NOT NULL DEFAULT 'user',
    slug         TEXT,
    cost_code    TEXT,
    sort_order   INTEGER     NOT NULL DEFAULT 0,
    archived     BOOLEAN     NOT NULL DEFAULT FALSE,
    created_by   TEXT,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Stable identity for a generated folder, independent of its display name.
-- Matching on the name alone meant renaming 'Photos' to 'Site Photos' made the
-- generator miss it and create 'Photos' all over again on the next load.
ALTER TABLE project_folders ADD COLUMN IF NOT EXISTS slug TEXT;

-- Set when a person renames a generated folder by hand. Cost-code folder
-- labels otherwise follow the cost-code master list on every load, so filling
-- that list in relabels the folders on jobs that already exist; a folder
-- someone renamed keeps the name they chose.
ALTER TABLE project_folders ADD COLUMN IF NOT EXISTS renamed_at TIMESTAMPTZ;

ALTER TABLE project_folders DROP CONSTRAINT IF EXISTS project_folders_kind_chk;
ALTER TABLE project_folders ADD  CONSTRAINT project_folders_kind_chk
  CHECK (kind IN ('fixed','cost_code','user'));

ALTER TABLE project_folders DROP CONSTRAINT IF EXISTS project_folders_division_chk;
ALTER TABLE project_folders ADD  CONSTRAINT project_folders_division_chk
  CHECK (division IN ('turf','dust','paving','kiewit','mansio','trucking','intercompany','quarry','purchase_orders'));

-- COALESCE(project_id, '') matches the predicate the handler uses. Plain
-- project_id could not: the queries originally said
-- `project_id IS NOT DISTINCT FROM $n` to cover the NULL (General area) case,
-- and that operator is not btree-indexable, so the third column was never used
-- and every read seq-scanned the table.
--
-- New NAMES, not a redefinition of the old ones: CREATE INDEX IF NOT EXISTS is
-- a no-op when the name already exists, so redefining idx_pf_scope in place
-- would silently keep the old definition on every database that already has it.
DROP INDEX IF EXISTS idx_pf_scope;
CREATE INDEX IF NOT EXISTS idx_pf_company_div_proj ON project_folders(company_code, division, COALESCE(project_id, ''));
CREATE INDEX IF NOT EXISTS idx_pf_parent ON project_folders(parent_id);

-- Two folders cannot share a name under the same parent. COALESCE is required
-- because Postgres treats NULLs as distinct in a unique index, which would let
-- duplicate root folders (parent_id NULL) and duplicate division-level folders
-- (project_id NULL) through.
CREATE UNIQUE INDEX IF NOT EXISTS idx_pf_unique_slug ON project_folders
  (company_code, division, COALESCE(project_id, ''), slug) WHERE slug IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_pf_unique_name ON project_folders
  (company_code, division, COALESCE(project_id, ''), COALESCE(parent_id, ''), lower(name));

-- One row per stored file. storage_key is the object-store path; nothing here
-- ever holds file bytes.
CREATE TABLE IF NOT EXISTS project_documents (
    id           TEXT        PRIMARY KEY,
    company_code TEXT        NOT NULL REFERENCES companies(code) ON DELETE CASCADE,
    division     TEXT        NOT NULL DEFAULT 'turf',
    project_id   TEXT,
    filename     TEXT        NOT NULL,
    content_type TEXT,
    size_bytes   BIGINT      NOT NULL DEFAULT 0,
    storage_key  TEXT        NOT NULL,
    storage_url  TEXT,
    note         TEXT,
    uploaded_by  TEXT,
    uploaded_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    deleted_at   TIMESTAMPTZ,
    deleted_by   TEXT,
    purge_after  TIMESTAMPTZ
);

-- How many times the purge sweep has failed to delete this object. Ordering
-- the sweep by this first stops a permanently undeletable object from sitting
-- at the head of every batch and starving everything behind it.
ALTER TABLE project_documents ADD COLUMN IF NOT EXISTS purge_attempts   INTEGER NOT NULL DEFAULT 0;
ALTER TABLE project_documents ADD COLUMN IF NOT EXISTS purge_last_error TIMESTAMPTZ;

ALTER TABLE project_documents DROP CONSTRAINT IF EXISTS project_documents_division_chk;
ALTER TABLE project_documents ADD  CONSTRAINT project_documents_division_chk
  CHECK (division IN ('turf','dust','paving','kiewit','mansio','trucking','intercompany','quarry','purchase_orders'));

DROP INDEX IF EXISTS idx_pd_scope;
CREATE INDEX IF NOT EXISTS idx_pd_company_div_proj ON project_documents(company_code, division, COALESCE(project_id, ''));
CREATE INDEX IF NOT EXISTS idx_pd_live    ON project_documents(company_code, division, deleted_at);
CREATE INDEX IF NOT EXISTS idx_pd_purge   ON project_documents(purge_after) WHERE purge_after IS NOT NULL;

-- Where a document appears. Several rows per document — one per folder it is
-- filed in, one per purchase order it is attached to, one per Procurement
-- line it is attached to. This is what lets a delivery ticket sit in a
-- cost-code folder AND under its PO without storing the file twice, and what
-- will let an invoice hang off a PO line later without a migration.
--   link_type 'folder'      target_id is a project_folders id
--   link_type 'po'          target_id is a purchase order id
--   link_type 'procurement' target_id is a procurement_items id (a line on a
--                           job's Procurement sheet). A file attached to a
--                           line is also filed in that line's cost-code folder,
--                           so the folder gathers every attachment of its
--                           section (api/lib/procurement-docs.js).
--   link_type 'po_line'     target_id is "<poId>:<lineId>", one delivery line
--                           of one purchase order (a line id alone is not
--                           unique across orders, and a Daily Tracking line
--                           can move to another order). A file attached to a
--                           delivery ALSO carries a 'po' link to its order, so
--                           the order's paperclip lists it and its PO
--                           subfolder holds it, and is filed in the cost-code
--                           folder of the line's code (else the order's), when
--                           the order has a job (api/lib/po-line-docs.js).
--                           Files stay with the order they were attached under.
-- target_id has no foreign key, for any type: a deleted Procurement line is a
-- soft delete, and its files keep the link so restoring the line brings them
-- back with it. A deleted order or delivery line touches no document either.
CREATE TABLE IF NOT EXISTS document_links (
    id           BIGSERIAL   PRIMARY KEY,
    document_id  TEXT        NOT NULL REFERENCES project_documents(id) ON DELETE CASCADE,
    company_code TEXT        NOT NULL,
    link_type    TEXT        NOT NULL,
    target_id    TEXT        NOT NULL,
    created_by   TEXT,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Widening the list is safe on a live database: every existing row already
-- passes the wider check. Narrowing it again would fail on any database that
-- holds a 'procurement' or 'po_line' link.
ALTER TABLE document_links DROP CONSTRAINT IF EXISTS document_links_type_chk;
ALTER TABLE document_links ADD  CONSTRAINT document_links_type_chk
  CHECK (link_type IN ('folder','po','procurement','po_line'));

CREATE UNIQUE INDEX IF NOT EXISTS idx_dl_unique ON document_links(document_id, link_type, target_id);
CREATE INDEX IF NOT EXISTS idx_dl_target ON document_links(link_type, target_id);

-- Every upload, delete, restore, rename, and link change. Same shape as
-- timesheet_audit_log / fuel_audit_log / dust_control_audit_log.
CREATE TABLE IF NOT EXISTS document_audit_log (
    id           BIGSERIAL   PRIMARY KEY,
    company_code TEXT        NOT NULL,
    division     TEXT        NOT NULL DEFAULT 'turf',
    document_id  TEXT,
    folder_id    TEXT,
    project_id   TEXT,
    action       TEXT        NOT NULL,
    actor        TEXT,
    actor_id     INTEGER,
    detail       JSONB,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE document_audit_log DROP CONSTRAINT IF EXISTS document_audit_action_chk;
ALTER TABLE document_audit_log ADD  CONSTRAINT document_audit_action_chk
  CHECK (action IN ('UPLOAD','DELETE','RESTORE','PURGE','RENAME','LINK','UNLINK','FOLDER_CREATE','FOLDER_RENAME','FOLDER_DELETE'));

CREATE INDEX IF NOT EXISTS idx_dal_company ON document_audit_log(company_code, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_dal_doc     ON document_audit_log(document_id, created_at DESC);

-- ─────────────────────────────────────────────────
-- TRUCKING — DRIVER REPORTS
-- What a driver reports back against a haul the Scheduler assigned them:
-- tons, loads, the hours they actually ran, ticket numbers and anything that
-- went wrong.
--
-- Deliberately its own table rather than a column on the schedule or a row in
-- truck_division_entries. The schedule is the dispatcher's, and a phone
-- writing into it would overwrite the board. truck_division_entries is
-- payroll's — those rows arrive from approved timesheets and are swept back
-- out on un-approval, so a driver's note has no standing there. This is a
-- third thing: the field's account of a plan, keyed to the assignment it
-- answers.
--
-- One report per assignment. A driver may revise their own until the office
-- has what it needs; updated_at carries when they last did.
-- ─────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS trucking_driver_reports (
    assignment_id  TEXT        NOT NULL,
    company_code   TEXT        NOT NULL REFERENCES companies(code) ON DELETE CASCADE,
    work_date      DATE        NOT NULL,
    driver_name    TEXT        NOT NULL,
    user_id        INTEGER,
    username       TEXT,
    tons           NUMERIC(14,4),
    loads          INTEGER,
    actual_start   TEXT,
    actual_end     TEXT,
    tickets        TEXT,
    notes          TEXT,
    submitted_at   TIMESTAMPTZ,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (company_code, assignment_id)
);
CREATE INDEX IF NOT EXISTS idx_tdr_company_date
    ON trucking_driver_reports(company_code, work_date DESC);
CREATE INDEX IF NOT EXISTS idx_tdr_company_driver
    ON trucking_driver_reports(company_code, driver_name, work_date DESC);

-- ─────────────────────────────────────────────────
-- QUARRY SALES SUBMISSIONS
-- The field side of the quarry's Sales Tracking tab. One row per load sold:
-- the date, the pit, who sold it, the customer, the product, the tons and how
-- it was paid — which is exactly the seven columns Sales Tracking opens with.
--
-- Two stages only, unlike Timesheet → Payroll and Fuel → Fuel Admin. There is
-- no office queue to sit in: submitting posts the sale straight into the
-- fct_quarry_sales blob (row id "qss-<id>-row") where the office prices it, so
-- an 'approved' state would name a step nobody performs. A draft is the
-- submitter's alone and can still be edited or thrown away.
--
-- The names are stored beside the ids on purpose. An id resolves against the
-- quarry's Manage Lists, and a customer deleted from that list a year later
-- would otherwise take the name off every sale ever made to them.
--
-- price_per_ton is what the load sold at, and amount_charged is what that
-- comes to: tons x price, rounded to the cent. Both are stored — the price
-- because it is the figure typed, the amount because it is the figure the
-- customer was billed and a multiplication is not worth re-deriving on every
-- read.
--
-- This ran the other way round first: the form asked for the amount and the
-- price was divided out of it. Multiplying is the better direction and not
-- only because the pit thinks in prices — a division does not come back. $100
-- over 3 tons is 33.3333 a ton, and 33.3333 times 3 is 99.9999, so the figure
-- stored was never quite the figure charged.
--
-- row_id is which Sales Tracking row this submission owns. Derivable from id,
-- and stored anyway: it is what a later sweep would key on, and a column is
-- cheaper to read than a convention nobody can grep for.
-- ─────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS quarry_sales_submissions (
    id             BIGSERIAL   PRIMARY KEY,
    company_code   TEXT        NOT NULL REFERENCES companies(code) ON DELETE CASCADE,
    user_id        INTEGER     NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    username       TEXT        NOT NULL,
    status         TEXT        NOT NULL DEFAULT 'draft'
                                CHECK (status IN ('draft','submitted')),

    work_date      DATE        NOT NULL,
    location_id    TEXT,
    location_name  TEXT,
    employee_id    TEXT,
    employee_name  TEXT,
    customer_id    TEXT,
    customer_name  TEXT,
    product_id     TEXT,
    product_name   TEXT,
    tons           NUMERIC(14,4),
    price_per_ton  NUMERIC(14,4),
    amount_charged NUMERIC(14,2),
    payment        TEXT,

    row_id         TEXT,
    submitted_at   TIMESTAMPTZ,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_qss_company_user_date
    ON quarry_sales_submissions(company_code, user_id, work_date DESC);
CREATE INDEX IF NOT EXISTS idx_qss_company_status
    ON quarry_sales_submissions(company_code, status, work_date DESC);
CREATE INDEX IF NOT EXISTS idx_qss_company_customer
    ON quarry_sales_submissions(company_code, customer_name, work_date DESC);

-- Added after the table shipped, so they have to reach a database that already
-- has the table — CREATE TABLE IF NOT EXISTS above would skip them there.
ALTER TABLE quarry_sales_submissions ADD COLUMN IF NOT EXISTS amount_charged NUMERIC(14,2);
ALTER TABLE quarry_sales_submissions ADD COLUMN IF NOT EXISTS price_per_ton  NUMERIC(14,4);

-- Sales recorded while the form asked for the amount instead of the price
-- carry no price of their own. Divide it back out of what they were charged,
-- which is exactly the figure their Sales Tracking row was already showing —
-- so nothing on screen changes, the column simply stops being empty. Guarded
-- on IS NULL so it is a no-op on every run after the first, and on tons > 0
-- so it cannot divide by zero.
--
-- Bounded by the same $1000 a ton the form accepts (MAX_PRICE in
-- api/quarry-sales-submissions.js — scripts/test-quarry-sales-submissions.js
-- fails if the two drift apart). A small enough tonnage divides out to a price
-- above that cap, and writing one in would leave a DRAFT the submitter can
-- neither save nor send: every write re-parses the row, and parsePrice refuses
-- it. Those keep a NULL price and are asked for one, and their amount is
-- untouched either way — dbToEntry hands back the figure they were charged
-- when there is no price to multiply.
-- NULLIF, not a bare tons > 0. Postgres does not promise to evaluate WHERE
-- conditions in the order they are written — the planner may reach the
-- division before the guard meant to protect it — so a single row with a zero
-- tonnage could raise division_by_zero, and this statement runs inside the
-- Vercel build. A schema step that throws takes the whole deploy with it.
-- NULLIF makes the divisor NULL instead: the quotient is NULL, the comparison
-- is NULL rather than true, and the row is simply not backfilled.
UPDATE quarry_sales_submissions
   SET price_per_ton = ROUND(amount_charged / NULLIF(tons, 0), 4)
 WHERE price_per_ton IS NULL
   AND amount_charged IS NOT NULL AND amount_charged > 0
   AND amount_charged / NULLIF(tons, 0) <= 1000;

-- ─────────────────────────────────────────────────
-- MATHIS — the division-aware assistant (api/ai/mathis.js)
--
-- Deliberately real tables rather than app_data blobs. An fct_mathis_* key
-- would be reachable through /api/data/[key].js, and divisionForKey() has no
-- prefix for it, so it would resolve to turf: every turf user in the company
-- could read every colleague's conversation, while a timesheet-only field
-- employee could not read their own. Scoping by (company_code, user_id) is
-- the property that makes a transcript private, and only a table has it.
-- ─────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS mathis_threads (
    id            BIGSERIAL     PRIMARY KEY,
    company_code  TEXT          NOT NULL REFERENCES companies(code) ON DELETE CASCADE,
    user_id       INTEGER       NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    -- The division the thread was opened in. Null means personal mode: a field
    -- employee asking about their own rows rather than about a division.
    division      TEXT,
    created_at    TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
    updated_at    TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_mathis_threads_owner
    ON mathis_threads (company_code, user_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS mathis_messages (
    id          BIGSERIAL     PRIMARY KEY,
    thread_id   BIGINT        NOT NULL REFERENCES mathis_threads(id) ON DELETE CASCADE,
    role        TEXT          NOT NULL CHECK (role IN ('user', 'assistant')),
    content     TEXT          NOT NULL,
    -- Stamped per message, not just per thread: a user can walk from paving to
    -- the quarry with the panel open, and an answer has to stay attributable
    -- to the division whose data actually produced it.
    division    TEXT,
    created_at  TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_mathis_messages_thread
    ON mathis_messages (thread_id, id);

-- MATHIS FILES WHAT IT IS GIVEN (PR 1F): the library documents a chat
-- question carried (a JSON array of ids), so a later turn can file "the
-- receipt I sent earlier". NULL on every message written before this column
-- and on every answer.
ALTER TABLE mathis_messages
  ADD COLUMN IF NOT EXISTS attachment_ids JSONB;

-- ─────────────────────────────────────────────────
-- MATHIS TURN LEDGER — what each answer drew on (sharing, PR 2)
--
-- Written by api/ai/mathis.js through api/lib/mathis-share.js writeTurn, in
-- one chained statement with the question and the answer. Nothing reads it
-- yet. turns counts the turns this server has stored in a conversation and
-- turn_no is the turn a message belongs to (a later share is a snapshot up
-- to a turn). A server from before the ledger, still answering during a
-- deploy, writes turn_no NULL and does not count its turn, so such a
-- message is placed by its id, never by turn_no.
-- sources_recorded is TRUE only on messages a production server wrote with
-- their keys. An older server, a preview, or the one fallback write leaves it
-- FALSE, and such a message is never shown to anyone else.
-- access_mark is a short mark of the owner's access when the message was
-- written (their levels, never their words), so a message stored without
-- its keys is held back from its owner once their access has changed.
--
-- mathis_turn_sources holds one row per key a message drew on. ref says which
-- part of the turn the key came from (d1, d2 and so on for each tool call in
-- order, a for the question's attachments, scan for division names in the
-- text, act, ctx, inh and ver). source_key names what was read, at the level
-- it was read (a dataset per division and tier, a division, a library
-- document, a job file, a change card and the like). detail keeps the
-- fields, digest parts, query input and library chunks behind a key. No
-- figure a tool read is copied in, but a query's input keeps its filter
-- values as written (an amount included, which can be one Mathis read
-- earlier in the turn) so the query can run again.
-- ─────────────────────────────────────────────────
ALTER TABLE mathis_threads
  ADD COLUMN IF NOT EXISTS turns INTEGER NOT NULL DEFAULT 0;

ALTER TABLE mathis_messages
  ADD COLUMN IF NOT EXISTS turn_no INTEGER;

ALTER TABLE mathis_messages
  ADD COLUMN IF NOT EXISTS sources_recorded BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE mathis_messages
  ADD COLUMN IF NOT EXISTS access_mark TEXT;

CREATE TABLE IF NOT EXISTS mathis_turn_sources (
    message_id    BIGINT  NOT NULL REFERENCES mathis_messages(id) ON DELETE CASCADE,
    thread_id     BIGINT  NOT NULL REFERENCES mathis_threads(id) ON DELETE CASCADE,
    company_code  TEXT    NOT NULL,
    ref           TEXT    NOT NULL,
    source_key    TEXT    NOT NULL,
    PRIMARY KEY (message_id, ref, source_key)
);

ALTER TABLE mathis_turn_sources
  ADD COLUMN IF NOT EXISTS source_doc_id BIGINT;

ALTER TABLE mathis_turn_sources
  ADD COLUMN IF NOT EXISTS label TEXT;

ALTER TABLE mathis_turn_sources
  ADD COLUMN IF NOT EXISTS detail JSONB;

ALTER TABLE mathis_turn_sources
  ADD COLUMN IF NOT EXISTS fetched_at TIMESTAMPTZ DEFAULT NOW();

CREATE INDEX IF NOT EXISTS idx_mathis_turn_sources_thread
    ON mathis_turn_sources (thread_id, message_id);

-- ─────────────────────────────────────────────────
-- MATHIS THREAD MARKS — one person's pins on conversations
--
-- One row per (person, conversation) that person has marked. pinned_at is
-- set by a pin (POST /api/ai/mathis-module, at most 20 per person) and
-- cleared by an unpin. A mark changes nothing for anybody else, and no read
-- deletes one: a pin on a conversation its person cannot open right now is
-- kept but neither listed nor counted. A mark goes with its conversation or
-- its person (ON DELETE CASCADE), never otherwise.
--
-- hidden_at and seen_through_id are written for conversations shared with
-- the person (MATHIS SHARES, below): Remove from my list, and how far they
-- have read.
--
-- idx_mathis_thread_marks_thread backs the cascade from mathis_threads, so
-- forgetting a conversation does not scan this table. The partial index is
-- the drawer's read and the pin limit's count.
-- ─────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS mathis_thread_marks (
    user_id          INTEGER       NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    thread_id        BIGINT        NOT NULL REFERENCES mathis_threads(id) ON DELETE CASCADE,
    company_code     TEXT          NOT NULL,
    pinned_at        TIMESTAMPTZ,
    hidden_at        TIMESTAMPTZ,
    seen_through_id  BIGINT,
    PRIMARY KEY (user_id, thread_id)
);

CREATE INDEX IF NOT EXISTS idx_mathis_thread_marks_thread
    ON mathis_thread_marks (thread_id);

CREATE INDEX IF NOT EXISTS idx_mathis_thread_marks_pins
    ON mathis_thread_marks (company_code, user_id) WHERE pinned_at IS NOT NULL;

-- ─────────────────────────────────────────────────
-- RECORD TOMBSTONES — deleted stays deleted, moved stays moved
--
-- One row per record a delete (or a division move) took away, keyed by
-- (company, kind, scope, record id). Kinds written today:
--   po         a purchase order, scope = the division whose list it left.
--              A half-landed move leaves the same order id in two division
--              lists on purpose, so deleting the leftover in one division
--              never touches the live copy in the other.
--   po_line    a delivery on an order, scope '' and record id
--              '<orderId>:<lineId>' (the same delivery in either copy).
--              Never written for a Daily Tracking line (id 'dr-<row>'), which
--              is re-derived from its row.
--   daily_row  a job cost row (daily_tracking.row_id), scope = its division.
--              Written for every row deleted, by any path. Those that named
--              no order are swept after 90 days (api/lib/daily-row-ops.js).
--
-- reason is 'deleted' or 'moved' (moved_to then names the division the order
-- went to). snapshot is the record as removed, which is what a restore puts
-- back. via says which path removed it (po-delete, job-page-put, po-save,
-- po-move, po-cascade, daily-delete, mathis ...). kind, reason and via are
-- checked in code, not here, so the lists can grow.
--
-- The tombstone is written in the SAME statement as the removal (a
-- data-modifying CTE beside the list's compare-and-set, or on the row
-- DELETE ... RETURNING), so there is never a state with one and not the
-- other. Every write that could bring the record back reads it inside its
-- own compare-and-set attempt (api/lib/po-sync.js, api/purchase-orders.js,
-- api/daily-rows.js). A restore lifts it in the statement that writes the
-- record back.
--
-- idx_record_tombstones_num backs the retired PO numbers a division answers
-- with (GET /api/purchase-orders).
-- ─────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS record_tombstones (
    company_code  TEXT         NOT NULL REFERENCES companies(code) ON DELETE CASCADE,
    kind          TEXT         NOT NULL,
    scope         TEXT         NOT NULL DEFAULT '',
    record_id     TEXT         NOT NULL,
    division      TEXT,
    parent_id     TEXT,
    reason        TEXT         NOT NULL DEFAULT 'deleted',
    moved_to      TEXT,
    po_number     TEXT,
    snapshot      JSONB,
    deleted_at    TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
    deleted_by    TEXT,
    via           TEXT,
    PRIMARY KEY (company_code, kind, scope, record_id)
);

CREATE INDEX IF NOT EXISTS idx_record_tombstones_num
    ON record_tombstones (company_code, kind, division, po_number);

-- The records of a kind removed from a division since a time, and the age
-- sweep of daily_row tombstones (api/lib/daily-row-ops.js).
CREATE INDEX IF NOT EXISTS idx_record_tombstones_kind_scope_at
    ON record_tombstones (company_code, kind, scope, deleted_at);

-- ─────────────────────────────────────────────────
-- RECORD TOMBSTONE REJECTS — what open tabs sent after a delete or a move
--
-- Append-only. A save from a tab opened before a delete or a move is answered
-- "deleted" or "moved" and its record is not stored again. What it carried is
-- kept here instead (capped at 64 KB), with who sent it and when, so the
-- restore card and the division's change log can show it. answer is
-- 'deleted', 'moved' or 'stale'. The same payload from the same person for
-- the same record is stored once (a tab re-sends its list on every save). No
-- foreign key to users, so a deleted login keeps its history. Those of kind
-- daily_row are swept after 90 days (api/lib/daily-row-ops.js).
-- ─────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS record_tombstone_rejects (
    id            BIGSERIAL    PRIMARY KEY,
    company_code  TEXT         NOT NULL REFERENCES companies(code) ON DELETE CASCADE,
    kind          TEXT         NOT NULL,
    scope         TEXT         NOT NULL DEFAULT '',
    record_id     TEXT         NOT NULL,
    division      TEXT,
    answer        TEXT         NOT NULL,
    user_id       INTEGER,
    username      TEXT,
    via           TEXT,
    payload       JSONB,
    created_at    TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_record_tombstone_rejects_rec
    ON record_tombstone_rejects (company_code, kind, scope, record_id, created_at);

CREATE INDEX IF NOT EXISTS idx_record_tombstone_rejects_div
    ON record_tombstone_rejects (company_code, division, created_at DESC);

-- ─────────────────────────────────────────────────
-- BLOB WRITE LEASES — a stored list's short write lease
--
-- A whole save of a stored list (api/lib/blob-entries.js) that met another
-- save six times running takes its key's lease for five seconds, merges once
-- more and writes, and drops the lease in that same write. While the lease
-- stands every other write of the key waits. A lease whose holder died
-- lapses at `until`, and the next writer takes it over. key is the company's
-- key (company code, a colon, the key). holder is the request that holds it.
-- The sweep removes leases past their time (api/cron/mathis-actions-sweep.js).
-- A handful of rows at most, so no index beyond the key.
-- ─────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS blob_write_leases (
    key     TEXT         PRIMARY KEY,
    holder  TEXT         NOT NULL,
    until   TIMESTAMPTZ  NOT NULL
);

-- ============================================================
-- MATHIS ACTIONS (Mathis action framework, PR 1b)
-- ============================================================
-- A change Mathis proposes in the chat is a row here. Nothing is saved to
-- the record until the user confirms the card. The card the user sees comes
-- from mathis_actions.card, built on the server from a fresh read at the
-- confirming login's level, never from message text. A confirm checks the
-- company, the user and the action's own thread in the same UPDATE.
-- turn_id makes a re-sent chat turn (the widget's JSON retry) reuse the
-- proposal it already made. Status and kind are checked in code, so the
-- lists can grow without a schema change. No FK to users or threads: the
-- log outlives a deleted thread.
CREATE TABLE IF NOT EXISTS mathis_actions (
    id            TEXT         PRIMARY KEY,
    company_code  TEXT         NOT NULL REFERENCES companies(code) ON DELETE CASCADE,
    user_id       INTEGER      NOT NULL,
    username      TEXT         NOT NULL,
    thread_id     BIGINT,
    turn_id       TEXT,
    source_text   TEXT         NOT NULL,
    kind          TEXT         NOT NULL,
    verb          TEXT         NOT NULL,
    division      TEXT         NOT NULL,
    status        TEXT         NOT NULL DEFAULT 'proposed',
    card          JSONB        NOT NULL,
    created_at    TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
    expires_at    TIMESTAMPTZ  NOT NULL,
    confirmed_by  INTEGER,
    confirmed_at  TIMESTAMPTZ,
    finished_at   TIMESTAMPTZ,
    attempts      INTEGER      NOT NULL DEFAULT 0,
    result        JSONB,
    undo_of       TEXT
);

CREATE INDEX IF NOT EXISTS idx_mathis_actions_owner
    ON mathis_actions (company_code, user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_mathis_actions_thread
    ON mathis_actions (thread_id, created_at);

CREATE INDEX IF NOT EXISTS idx_mathis_actions_div
    ON mathis_actions (company_code, division, created_at DESC);

CREATE UNIQUE INDEX IF NOT EXISTS uq_mathis_actions_turn
    ON mathis_actions (company_code, user_id, turn_id) WHERE turn_id IS NOT NULL;

-- One row per record a card changes (PR 1 cards change one record each).
-- base_print is the fingerprint of the shown fields when the card was built,
-- after_print the fingerprint right after the confirm (undo needs it).
CREATE TABLE IF NOT EXISTS mathis_action_items (
    action_id     TEXT         NOT NULL,
    seq           INTEGER      NOT NULL,
    kind          TEXT         NOT NULL,
    division      TEXT         NOT NULL,
    record_id     TEXT         NOT NULL,
    base_print    TEXT,
    request       JSONB        NOT NULL,
    before        JSONB,
    after         JSONB,
    after_print   TEXT,
    status        TEXT         NOT NULL DEFAULT 'proposed',
    result        JSONB,
    PRIMARY KEY (action_id, seq)
);

-- Append-only audit of every proposal, confirm, refusal and result. Rate
-- limits count rows here. Division admins read their division's rows.
CREATE TABLE IF NOT EXISTS mathis_action_log (
    id            BIGSERIAL    PRIMARY KEY,
    company_code  TEXT         NOT NULL REFERENCES companies(code) ON DELETE CASCADE,
    action_id     TEXT         NOT NULL,
    seq           INTEGER,
    event         TEXT         NOT NULL,
    user_id       INTEGER,
    username      TEXT,
    division      TEXT,
    detail        JSONB,
    created_at    TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_mathis_action_log_user
    ON mathis_action_log (company_code, user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_mathis_action_log_action
    ON mathis_action_log (action_id, id);

CREATE INDEX IF NOT EXISTS idx_mathis_action_log_div
    ON mathis_action_log (company_code, division, created_at DESC);

-- Spend cap. One row per user per day, incremented atomically BEFORE the model
-- is called. A read-then-write counter is a race every concurrent serverless
-- instance wins at once, which is exactly the case a cap exists for.
CREATE TABLE IF NOT EXISTS mathis_usage (
    company_code  TEXT          NOT NULL REFERENCES companies(code) ON DELETE CASCADE,
    user_id       INTEGER       NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    day           DATE          NOT NULL,
    turns         INTEGER       NOT NULL DEFAULT 0,
    PRIMARY KEY (company_code, user_id, day)
);

-- Scan Receipt on the Purchase Orders page reads PDFs as well as photos. Each
-- PDF it sends to the model is counted here, in the same statement that checks
-- the day's limit (api/ai/receipt-scan.js PDF_DAILY_READS). Photos are not
-- counted. A row a PDF scan starts has turns 0, which Mathis adds to as before.
ALTER TABLE mathis_usage ADD COLUMN IF NOT EXISTS receipt_pdf_scans INTEGER NOT NULL DEFAULT 0;

-- ─────────────────────────────────────────────────
-- MATHIS SHARES — a Mathis-page conversation shared with people in the
-- company (sharing, PR 4: api/ai/mathis-module.js, api/lib/mathis-share.js)
--
-- One mathis_thread_shares row per shared conversation, written only by its
-- owner: who it reaches (named people in mathis_thread_people, a division
-- from a level, or the whole company from a level, which only a company
-- admin may choose) and how far it is shared. through_turn is the
-- conversation's turn count when Share (or Share the rest) was pressed, so
-- a later question stays private, and through_message_id is the newest
-- message then. version is bumped by every change, so a change sent from a
-- stale tab is refused. A share never decides what anyone sees: each
-- question and answer is checked against the reader's own access on every
-- request. Shares and people go with the conversation, the owner or the
-- person (ON DELETE CASCADE).
--
-- mathis_share_audit keeps one row per share, change, Share the rest,
-- unshare and forget of a shared conversation: ids, levels, divisions,
-- counts and turn numbers, never words or names. It also counts the
-- hourly limit on sharing changes. It is append-only: the REVOKE makes an
-- UPDATE, DELETE or TRUNCATE by the app's own role an error, and the two
-- rules turn an UPDATE or DELETE that gets past it into nothing. It has no
-- foreign key, so no cascade can take a row away.
--
-- mathis_usage.people_lookups counts a person's name searches in the share
-- form per day (at most 200).
--
-- This text is frozen once pushed: a later change is an ADD COLUMN IF NOT
-- EXISTS or a new CREATE INDEX IF NOT EXISTS below it, never an edit of a
-- CREATE above (scripts/test-mathis-share-sql.js keeps a copy).
-- ─────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS mathis_thread_shares (
    id                  BIGSERIAL     PRIMARY KEY,
    thread_id           BIGINT        NOT NULL UNIQUE REFERENCES mathis_threads(id) ON DELETE CASCADE,
    company_code        TEXT          NOT NULL REFERENCES companies(code) ON DELETE CASCADE,
    owner_id            INTEGER       NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    visibility          TEXT          NOT NULL DEFAULT 'people',
    division            TEXT,
    min_level           TEXT          NOT NULL DEFAULT 'basic',
    through_turn        INTEGER       NOT NULL,
    through_message_id  BIGINT        NOT NULL,
    version             INTEGER       NOT NULL DEFAULT 1,
    shared_at           TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
    updated_at          TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_mathis_thread_shares_audience
    ON mathis_thread_shares (company_code, visibility, division);

CREATE TABLE IF NOT EXISTS mathis_thread_people (
    share_id      BIGINT        NOT NULL REFERENCES mathis_thread_shares(id) ON DELETE CASCADE,
    thread_id     BIGINT        NOT NULL REFERENCES mathis_threads(id) ON DELETE CASCADE,
    user_id       INTEGER       NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    company_code  TEXT          NOT NULL,
    added_at      TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
    PRIMARY KEY (share_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_mathis_thread_people_user
    ON mathis_thread_people (company_code, user_id);

CREATE INDEX IF NOT EXISTS idx_mathis_thread_people_thread
    ON mathis_thread_people (thread_id);

CREATE TABLE IF NOT EXISTS mathis_share_audit (
    id            BIGSERIAL     PRIMARY KEY,
    company_code  TEXT          NOT NULL,
    thread_id     BIGINT,
    actor_id      INTEGER,
    action        TEXT          NOT NULL,
    detail        JSONB,
    created_at    TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_mathis_share_audit_actor
    ON mathis_share_audit (company_code, actor_id, created_at DESC);

REVOKE UPDATE, DELETE, TRUNCATE ON mathis_share_audit FROM CURRENT_USER;

CREATE OR REPLACE RULE mathis_share_audit_no_update AS ON UPDATE TO mathis_share_audit DO INSTEAD NOTHING;

CREATE OR REPLACE RULE mathis_share_audit_no_delete AS ON DELETE TO mathis_share_audit DO INSTEAD NOTHING;

ALTER TABLE mathis_usage ADD COLUMN IF NOT EXISTS people_lookups INTEGER NOT NULL DEFAULT 0;

-- A follow-up (sharing PR 6): a reader's own new conversation, started from
-- a conversation shared with them. seed_thread_id is the shared one and
-- seed_through_turn how far it was shared when the follow-up started. Each
-- turn re-reads only what the reader may see of it now, up to that turn.
-- No foreign key: the shared one may be forgotten while the follow-up stays,
-- and its answers are then held back (their thr: key).
ALTER TABLE mathis_threads ADD COLUMN IF NOT EXISTS seed_thread_id BIGINT;
ALTER TABLE mathis_threads ADD COLUMN IF NOT EXISTS seed_through_turn INTEGER;

-- A chat's title (Mathis, part 2): a few plain words made once when a
-- question starts it (api/lib/mathis-title.js) or typed by its owner with
-- Rename. title_by says which: 'auto' or 'person' (checked in code, never a
-- list here). NULL until there is one, and the list then shows the first
-- question. Only the owner's own list reads it: a shared view always names
-- a chat by its first question the reader may see. Written only on the live
-- site, and never holds a figure (api/lib/mathis-words.js).
ALTER TABLE mathis_threads ADD COLUMN IF NOT EXISTS title TEXT;
ALTER TABLE mathis_threads ADD COLUMN IF NOT EXISTS title_by TEXT;

-- Search over a person's own chats (GET /api/ai/mathis-module?search=): the
-- words of each message, English stemming. The search always joins back to
-- the owner's company and user, and a held answer is never matched.
-- Built concurrently first by scripts/run-schema.js (PREBUILT_INDEXES), so
-- this line finds it there, and builds it only where that could not be done.
CREATE INDEX IF NOT EXISTS idx_mathis_messages_fts
  ON mathis_messages USING GIN (to_tsvector('english', content));

-- ─────────────────────────────────────────────────
-- MATHIS GAPS — the questions it could not answer
--
-- One row per turn that ran into something missing: a division with no digest
-- behind it, a tool refused, a tool that failed. The plan for filling those
-- gaps was always "don't build speculatively, log what people actually ask" —
-- this is that log, and the order to work in is:
--
--   SELECT kind, division, count(*) AS hits, max(created_at) AS last_seen
--     FROM mathis_gaps
--    WHERE company_code = 'YOURCODE' AND created_at > NOW() - INTERVAL '30 days'
--    GROUP BY kind, division
--    ORDER BY hits DESC
--
-- `asked` is the user's own question, which is the part worth reading: two
-- people hitting the same division for completely different reasons is a
-- different piece of work from twenty people asking the same thing.
-- ─────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS mathis_gaps (
    id            BIGSERIAL     PRIMARY KEY,
    company_code  TEXT          NOT NULL REFERENCES companies(code) ON DELETE CASCADE,
    user_id       INTEGER       NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    -- 'division_unsupported' | 'tool_refused' | 'tool_error'
    kind          TEXT          NOT NULL,
    division      TEXT,
    detail        TEXT,
    asked         TEXT,
    created_at    TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_mathis_gaps_rollup
    ON mathis_gaps (company_code, kind, division, created_at DESC);

-- ─────────────────────────────────────────────────
-- MATHIS FEEDBACK — was that answer any good
--
-- mathis_gaps records what Mathis could not answer. This records what it
-- answered badly, which is the harder half: a wrong answer looks exactly like
-- a right one until somebody who knows the jobs says otherwise.
--
-- The digests are stored alongside the reply on purpose. "This answer was
-- wrong" is nearly useless on its own — what makes it fixable is knowing
-- whether the figures it was given were wrong (a digest problem) or the
-- figures were right and it described them badly (a prompt problem). Those
-- have completely different fixes and the reply alone cannot tell them apart.
--
--   SELECT verdict, division, count(*) FROM mathis_feedback
--    WHERE company_code = 'YOURCODE' GROUP BY verdict, division
--
-- ─────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS mathis_feedback (
    id            BIGSERIAL     PRIMARY KEY,
    company_code  TEXT          NOT NULL REFERENCES companies(code) ON DELETE CASCADE,
    user_id       INTEGER       NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    thread_id     BIGINT        REFERENCES mathis_threads(id) ON DELETE SET NULL,
    verdict       TEXT          NOT NULL CHECK (verdict IN ('up', 'down')),
    division      TEXT,
    asked         TEXT,
    answered      TEXT,
    -- What the answer was built from. Capped by the endpoint before it gets
    -- here; a digest is bounded, but a bounded thing stored forever is not.
    digests       JSONB,
    note          TEXT,
    created_at    TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_mathis_feedback_rollup
    ON mathis_feedback (company_code, verdict, created_at DESC);

-- ─────────────────────────────────────────────────
-- MATHIS THUMBS TIED TO THE EXACT ANSWER (learning plan, part 8)
--
-- A thumb names the answer it is about: message_id is an answer in the
-- person's own chat, checked by api/ai/mathis-feedback.js in one statement
-- (an id that does not check out is dropped, never refused). With it, asked
-- and answered are read again from mathis_messages (from_server TRUE) and
-- the answer's mathis_turn_sources rows are copied into keys, in the shape
-- api/lib/mathis-share.js judges ({ ref, key, doc, detail }). keys NULL
-- means no keys: an answer stored without them, no answer found, or a row
-- a preview deploy last wrote; a later reader treats such a row as counts
-- only. One thumb per person per answer: a second press, or the other
-- thumb, updates the row (updated_at). kind is 'thumb' or 'correction';
-- reason is a comma list of wrong_figure, wrong_record, not_asked,
-- too_much, missing, other; renders is what the asking page could draw.
-- All values are checked in the endpoint, never by a CHECK here.
-- ─────────────────────────────────────────────────
ALTER TABLE mathis_feedback ADD COLUMN IF NOT EXISTS message_id  BIGINT REFERENCES mathis_messages(id) ON DELETE SET NULL;
ALTER TABLE mathis_feedback ADD COLUMN IF NOT EXISTS kind        TEXT NOT NULL DEFAULT 'thumb';
ALTER TABLE mathis_feedback ADD COLUMN IF NOT EXISTS reason      TEXT;
ALTER TABLE mathis_feedback ADD COLUMN IF NOT EXISTS keys        JSONB;
ALTER TABLE mathis_feedback ADD COLUMN IF NOT EXISTS renders     JSONB;
ALTER TABLE mathis_feedback ADD COLUMN IF NOT EXISTS from_server BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE mathis_feedback ADD COLUMN IF NOT EXISTS updated_at  TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS idx_mathis_feedback_message ON mathis_feedback (message_id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_mathis_feedback_thumb
    ON mathis_feedback (message_id, user_id) WHERE kind = 'thumb' AND message_id IS NOT NULL;

-- The gap log, pointed at the conversation and answer around each row
-- (written after the turn is stored, so both ids are known). Three more
-- kinds, checked in api/ai/mathis.js: 'no_data' (the answer said it does
-- not have it), 'refused' (the model declined) and 'no_help' (get_help had
-- nothing written down). They are phrase matches and counts only.
ALTER TABLE mathis_gaps ADD COLUMN IF NOT EXISTS thread_id  BIGINT REFERENCES mathis_threads(id)  ON DELETE SET NULL;
ALTER TABLE mathis_gaps ADD COLUMN IF NOT EXISTS message_id BIGINT REFERENCES mathis_messages(id) ON DELETE SET NULL;
-- A deleted chat or answer clears these (ON DELETE SET NULL): indexed, so
-- that is not a walk over the whole gap log. A soft gap keeps no words of
-- the question (asked NULL): it is counts only, and points at its answer.
CREATE INDEX IF NOT EXISTS idx_mathis_gaps_message ON mathis_gaps (message_id) WHERE message_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_mathis_gaps_thread  ON mathis_gaps (thread_id)  WHERE thread_id  IS NOT NULL;

-- MATHIS TURN STATS: one row per stored answer, numbers only, never a word
-- of the question or the answer. The same counts the one log line per
-- question already measures (api/ai/mathis.js answerLogLine), kept per
-- answer with a short hash of the system prompt (prompt_rev), so answers
-- before and after a change can be counted. Written only by a production
-- server (share_.tracksHere()). Goes with its answer.
CREATE TABLE IF NOT EXISTS mathis_turn_stats (
    message_id         BIGINT       PRIMARY KEY REFERENCES mathis_messages(id) ON DELETE CASCADE,
    company_code       TEXT         NOT NULL REFERENCES companies(code) ON DELETE CASCADE,
    model              TEXT,
    effort             TEXT,
    speed              TEXT,
    prompt_rev         TEXT,
    model_calls        SMALLINT,
    tool_calls         SMALLINT,
    ms_total           INTEGER,
    ms_first_text      INTEGER,
    input_tokens       INTEGER,
    cache_read_tokens  INTEGER,
    cache_write_tokens INTEGER,
    output_tokens      INTEGER,
    ended              TEXT,
    created_at         TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_mathis_turn_stats_company
    ON mathis_turn_stats (company_code, created_at DESC);

-- ─────────────────────────────────────────────────
-- MATHIS JOB FACTS — one row per job per day
--
-- Everything else Mathis reads is a snapshot of NOW. Nothing in this system
-- records what a job looked like last month, so "how has profit trended" had
-- no answer that was not invented, and the honest reply was to name the
-- missing thing. This is the missing thing.
--
-- Written nightly by api/cron/job-snapshot.js through the SAME rowsFor path
-- the digests use, so a figure here and the figure on the page came from one
-- piece of arithmetic. A separate query that recomputed them would drift, and
-- a trend built on a drifting figure is worse than no trend.
--
-- What a row IS: the projection as it stood at the end of that day. What it is
-- NOT: what was spent that day. actual_cost is cost-to-date, so the series
-- climbs; the day-over-day difference is what was booked, and only if nobody
-- edited a bid item. projected_profit can move because cost was booked OR
-- because somebody changed the contract value, and the row cannot tell those
-- apart. api/lib/mathis-digests.js states both in the history digest's limits.
--
-- (company_code, division, project_id, day) is the natural key, so a re-run on
-- the same day overwrites rather than doubling. That matters: a cron that
-- fires twice, or a manual catch-up run, must not fabricate a second data
-- point for a day that already has one.
-- ─────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS mathis_job_facts (
    company_code      TEXT          NOT NULL REFERENCES companies(code) ON DELETE CASCADE,
    division          TEXT          NOT NULL,
    project_id        TEXT          NOT NULL,
    day               DATE          NOT NULL,
    job_name          TEXT,
    job_number        TEXT,
    status            TEXT,
    complete          BOOLEAN       NOT NULL DEFAULT FALSE,
    contract          NUMERIC(16,2),
    bid               NUMERIC(16,2),
    actual_cost       NUMERIC(16,2),
    projected_cost    NUMERIC(16,2),
    variance          NUMERIC(16,2),
    projected_profit  NUMERIC(16,2),
    actual_profit     NUMERIC(16,2),
    captured_at       TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
    PRIMARY KEY (company_code, division, project_id, day)
);

-- The read the history digest makes: one division's window, newest first.
CREATE INDEX IF NOT EXISTS idx_mathis_job_facts_window
    ON mathis_job_facts (company_code, division, day DESC);

-- gp_earned: gross profit earned to date, the figure the pages label GP Earned
-- to Date (report.gpEarnedToDate). The contract is earned cost-to-cost —
-- actual_cost over projected_cost is the share complete — less the cost to
-- date. It replaces actual_profit, which was contract minus cost-to-date: that
-- set the whole contract against part of the cost and posted most of every
-- live job's contract as profit. actual_profit is no longer written or read.
-- It stays only because dropping a column from a build step is not something
-- to do unasked; every value in it can be recomputed from contract and
-- actual_cost on the same row.
ALTER TABLE mathis_job_facts ADD COLUMN IF NOT EXISTS gp_earned NUMERIC(16,2);

-- Backfill the history from the figures each row already carries, so a trend
-- read across the switch compares like with like instead of splicing the old
-- figure onto the new one. Exactly the arithmetic of report.gpEarnedToDate():
-- earned share 1 unless projected_cost exceeds actual_cost. Guarded on
-- gp_earned IS NULL so it is a no-op on every run after the first — the
-- nightly write fills the column from then on — and on contract and spend,
-- the same rows the function returns null for. NULLIF for the reason the
-- quarry backfill above gives: this runs inside the Vercel build, and a
-- division_by_zero there takes the whole deploy with it.
UPDATE mathis_job_facts
   SET gp_earned = ROUND(contract * (CASE WHEN projected_cost > actual_cost
                                          THEN actual_cost / NULLIF(projected_cost, 0)
                                          ELSE 1 END) - actual_cost, 2)
 WHERE gp_earned IS NULL
   AND contract > 0
   AND actual_cost > 0;

-- ── Division override: where an approved day's cost was SENT ───────────────
-- A driver names one division on his timesheet and the whole day used to
-- follow it. Payroll can now route individual split rows elsewhere at approval
-- time — see SPLIT_DEST_DIVISIONS in api/timesheet-entries.js — because "he
-- filed ten hours against the turf job and four of them were a haul for EAI"
-- had no other answer short of sending the day back.
--
-- This column holds ONLY the rows sent to a division whose cost tracking is a
-- JSON blob (trucking, dust, quarry). Rows sent to another daily_tracking
-- division (turf/paving/kiewit) are NOT stored here: those land as real rows
-- carrying their own division and project_id, a supervisor may re-code them in
-- the destination tab afterwards, and the modal must reopen on what the tab
-- actually holds rather than on what was saved. The blob tabs have no column
-- for a cost code or a split row, so a row sent there cannot be read back out
-- of them — this is what lets Edit Split reopen it instead of silently
-- dropping it on the next save.
--
-- Cleared whenever the rows are (un-approve, delete), so it can never outlive
-- the cost it describes.
ALTER TABLE timesheet_entries ADD COLUMN IF NOT EXISTS split_destinations JSONB;

-- ─────────────────────────────────────────────────
-- TIMESHEET ENTRIES — proposed_split, and who proposed it
-- ─────────────────────────────────────────────────
-- A COST CODE BEFORE THE ENTRY IS APPROVED, which had nowhere to live.
--
-- timesheet_entries carries no cost_code column and never has: the code first
-- exists as a daily_tracking row, and those rows are created only by approval
-- (insertSplitRows in api/timesheet-entries.js). GET ?action=split does not
-- read a stored split — it RECONSTRUCTS one from the injected rows. So coding
-- and approving were not merely done together, they were the same act, and the
-- only way to separate them is to give a proposed split somewhere to sit.
--
-- Most crews need none of this: the supervisor is on site daily, knows what
-- each man did, and codes as he approves. One does not — a supervisor covering
-- several jobs is not on each of them every day, so an hourly foreman runs the
-- site, phones the codes in, and the supervisor types what he is told about a
-- job he was not on. This column is that phone call, written down.
--
--   NULL → nobody pre-coded. Every entry ever submitted before this existed,
--          and every crew that never turns coding on. The approve modal opens
--          blank and behaves exactly as it always has. This is why the column
--          has no DEFAULT: "nobody said" must stay distinguishable from an
--          answer, the same rule as haul_off_site_hours and time_off_hours.
--   [...] → a split proposed by a coder, in the shape validateSplit accepts
--          and the approve modal pre-fills from. It is a SUGGESTION and
--          nothing else: no daily_tracking row, no status change, no money.
--
-- THE APPROVER OVERWRITES IT. On approve the split actually accepted is
-- written back here, replacing whatever was proposed. That is not bookkeeping
-- tidiness — un-approve deletes the injected rows (removeSplitRows) and the
-- approver's answer survives nowhere else, so without the write-back a
-- re-approve would silently restore the FOREMAN's original codes over the
-- supervisor's correction, on precisely the entries someone already found
-- wrong. coded_by_* keeps naming whoever last wrote the column, so the audit
-- reads truthfully after a write-back too.
ALTER TABLE timesheet_entries ADD COLUMN IF NOT EXISTS proposed_split      JSONB;
ALTER TABLE timesheet_entries ADD COLUMN IF NOT EXISTS coded_by_user_id    INTEGER;
ALTER TABLE timesheet_entries ADD COLUMN IF NOT EXISTS coded_by_name       TEXT;
ALTER TABLE timesheet_entries ADD COLUMN IF NOT EXISTS coded_at            TIMESTAMPTZ;

-- The hours the proposal was written against. A coder balances his split to
-- the entry's hours, and payroll may edit those hours afterwards — a proposal
-- that no longer adds up is stale, and the approve modal has to say so rather
-- than pre-fill a breakdown that will fail validateSplit at the last step.
ALTER TABLE timesheet_entries ADD COLUMN IF NOT EXISTS coded_for_hours     NUMERIC(6,2);

-- WHICH OF THE TWO WRITERS put the split there. The column above holds both,
-- and they are not the same fact:
--
--   'precode' → a coder PROPOSED this. Somebody who was on the job says this
--               is what happened, and the approver has not looked yet. Worth
--               announcing on screen, and worth honouring on the bulk panel.
--   'approve' → the approver ACCEPTED this. It is a replay of a decision
--               already made, kept only so that un-approving and re-approving
--               does not resurrect the foreman's first draft over it.
--   NULL      → neither; nothing was ever written here.
--
-- Without the distinction an un-approved entry is indistinguishable from a
-- proposal: status returns to 'submitted' and the coded_* columns still hold
-- the approver's own answer, so the queue chip announces him to himself as
-- "somebody who was on the job", and the bulk panel posts his old split over
-- the cost code he has just typed on the card. Status cannot answer this —
-- an un-approved entry is genuinely 'submitted' — so the writer has to say.
ALTER TABLE timesheet_entries ADD COLUMN IF NOT EXISTS coded_source        TEXT;
ALTER TABLE timesheet_entries DROP CONSTRAINT IF EXISTS timesheet_entries_coded_source_check;
ALTER TABLE timesheet_entries ADD CONSTRAINT timesheet_entries_coded_source_check
  CHECK (coded_source IS NULL OR coded_source IN ('precode','approve'));

-- THE DRIVE, AS THE MAN ON THE JOB COUNTS IT — which is not always what the
-- employee filed. A foreman coding his crew knows who rode out with him and
-- how long it took; the employee's own entry may say nothing at all, because
-- the travel boxes on the timesheet are optional and routinely left blank.
--
-- It is a SUGGESTION and nothing else, exactly like proposed_split beside it.
-- The entry's own travel_to_site_hours / travel_to_shop_hours / travel_hours
-- are untouched by pre-coding, so nobody's paid hours move until the approver
-- decides: payroll.html shows the figure, and applying it is an ordinary edit
-- to the entry through PUT /api/timesheet-entries.
--
-- coded_for_hours is stored as computed_hours + THIS figure, not the entry's,
-- because that is the total the proposal actually allocates. The two read
-- together is what lets payroll tell the three cases apart:
--
--   proposed_travel_hours IS NULL      → nothing proposed about the drive.
--                                        Every entry coded before this existed.
--   = travel_hours                     → the coder agreed with the timesheet.
--                                        coded_for_hours matches the day as it
--                                        stands and the proposal pre-fills.
--   ≠ travel_hours                     → the coder is asking for a different
--                                        drive. coded_for_hours will NOT match
--                                        the day until somebody applies it, and
--                                        that mismatch must read as "waiting on
--                                        a decision", not as the stale proposal
--                                        an edit to the hours leaves behind.
--
-- Cleared with the rest of the coding columns whenever they are: an edit that
-- moves the day drops it, and an approval writes back over it, because by then
-- the question has been answered one way or the other.
ALTER TABLE timesheet_entries ADD COLUMN IF NOT EXISTS proposed_travel_hours NUMERIC(6,2);

-- The coder's queue: submitted entries on a job+date, which is one of the two
-- ways a site lead is scoped (he may code the day he himself worked, on the job
-- he worked it). The other — a day whose employee named him as supervisor —
-- needs no index of its own: it is only ever tested against the submitted rows
-- of the one day the page is reading.

-- ── SEND — the coder hands a coded day to the supervisor who approves it ───
-- The crew picks their FOREMAN as supervisor so the day reaches his Code Time
-- queue. He is not the one who approves it, so once it is coded he sends it
-- on: ?action=send re-points supervisor_id / supervisor_name at the approver
-- he picks, and the day turns up under that name in payroll's Pending Review
-- exactly as though the crew had picked the approver themselves. Nothing on
-- the approving side had to change to receive it.
--
-- These three say it happened. Re-pointing the supervisor alone would leave no
-- way to tell a day the foreman handed on from one the crew routed straight to
-- the approver, and the foreman's own page needs to know which of his days are
-- already gone — a day he sent keeps showing on it, read-only, until it is
-- approved, so "did that go through?" has an answer on the screen.
--
-- Cleared with the coding columns when an edit moves the day to another job,
-- date, division or type: what was sent was a set of codes for one day, and
-- that day no longer exists.
ALTER TABLE timesheet_entries ADD COLUMN IF NOT EXISTS sent_at         TIMESTAMPTZ;
ALTER TABLE timesheet_entries ADD COLUMN IF NOT EXISTS sent_by_user_id INTEGER;
ALTER TABLE timesheet_entries ADD COLUMN IF NOT EXISTS sent_by_name    TEXT;
CREATE INDEX IF NOT EXISTS idx_ts_job_day
  ON timesheet_entries(company_code, division, job_id, work_date)
  WHERE status = 'submitted';

-- ── WHICH equipment was run, not merely whether ───────────────────────────
-- operated_equipment is a boolean, and a boolean is half an answer: a cost row
-- is coded per MACHINE, at that machine's rate. "Yes" with no name on it was
-- reconstructed days later from the schedule, by someone who was not on the
-- job — and a pickup priced as an excavator is not a rounding error.
--
-- An ARRAY because a day is routinely more than one piece: the pickup that got
-- the operator to the job, then the excavator he ran once he arrived.
--
-- ORDER IS MEANINGFUL, so do not sort or reverse this. It is the order he named
-- them, biggest first per the form's prompt, and payroll's split modal walks it
-- in that order: the first machine lands on the row that already carries the
-- job's cost code, and each one after it opens a row the approver still has to
-- code. Re-ordering the array silently re-assigns which machine's hours are
-- billed under the coded row. See splitFillNamedEquipment in payroll.html.
--
-- Each element is { "name": <equipment_list name>, "hours": <number|null> }.
-- The HOURS are what make the field pay for itself: payroll's split modal codes
-- a cost row per machine at that machine's hourly rate, and it now opens with
-- both already filled in from the man who was on the seat — the same way the
-- travel legs fill the travel row's hours. null hours mean he named the machine
-- and not the time, and the modal leaves that figure to the approver rather
-- than inventing one the job gets billed for.
--
-- Names are the company's own equipment_list vocabulary — the timesheet picks
-- them from that list — so they compare directly against daily_tracking.
-- equipment without translation. They are NOT a foreign key: a piece renamed or
-- retired afterwards must not make an already-filed day unsaveable, the same
-- latitude truck_unit has.
--
--   NULL → no machine named. Every entry whose answer is No, every time-off
--          row, every entry filed before this existed — AND every ordinary Yes
--          whose operator did not fill this in, which is a routine answer and
--          not a defect: naming the machine is optional on the timesheet and
--          never blocks the save, so a Yes with no names means the approver
--          codes the machine himself, exactly as he did before this column.
--          api/timesheet-entries.js forces it to NULL on any answer but Yes,
--          so the two fields can never disagree.
-- Idempotent so existing deployments pick it up the next time run-schema runs.
ALTER TABLE timesheet_entries ADD COLUMN IF NOT EXISTS equipment_used JSONB;

-- ── EMPLOYEES — contact card: cell, email, and who they report to ──────────
-- The roster already knew who everyone was and what they cost. It did not know
-- how to reach them, so the phone numbers lived in six people's phones and the
-- reporting line lived in whoever had been here longest. Both now sit on the
-- person, once, and the Team Directory on divisions.html reads and writes them.
--
-- Global for the same reason is_supervisor and is_driver are: a man's cell
-- number does not change when he works for paving instead of turf, and those
-- divisions keep separate roster blobs. Written only through
-- PATCH /api/employees?name= — the bulk PUT and syncLists both leave these
-- columns out of their UPDATE SET, so saving a division's employee list can
-- never blank a number nobody has written down anywhere else.
--
-- supervisor_name holds the NAME rather than an id on purpose: half the roster
-- exists only in paving's list blob or in quarry_employees and has no
-- employees.id to point at, and a foreign key would have made the field
-- unfillable for exactly the field crews it is most useful for.
ALTER TABLE employees ADD COLUMN IF NOT EXISTS phone           TEXT;
ALTER TABLE employees ADD COLUMN IF NOT EXISTS email           TEXT;
ALTER TABLE employees ADD COLUMN IF NOT EXISTS supervisor_name TEXT;

-- "Show me everyone reporting to X" — the directory's own grouping read.
CREATE INDEX IF NOT EXISTS idx_employees_supervisor_name
  ON employees(company_code, supervisor_name)
  WHERE supervisor_name IS NOT NULL;

-- ── QUARRY CRUSHING — what the plant was making ───────────────────────────
-- Crushing Tracking has always had a Product column and nothing ever filled
-- it: rows typed into the quarry tab could carry one, but every row injected
-- from an approved timesheet landed blank, and those are most of them. So the
-- tons existed and the material they were did not, which put every per-product
-- figure — tons/hour by material, cost per ton, what is actually on the
-- ground — out of reach. Payroll now asks the question at the approval, where
-- the supervisor signing the day is the one person who knows the answer.
--
-- The id/name PAIR, matching quarry_sales_entries: sales have always been
-- product-tagged, and on-hand is production minus sales, so the two sides have
-- to group the same way. The id survives a rename in Manage Lists; the name is
-- what the grid prints and what still matches when a product was free-typed
-- before it was on the list.
--
-- Nullable and unbackfilled on purpose. Every crushing row posted before this
-- has no answer, and inventing one would be a guess written into the books —
-- they stay untagged, and re-opening the day in payroll is what tags them.
-- Idempotent so existing deployments pick it up the next time run-schema runs.
ALTER TABLE quarry_crushing_entries ADD COLUMN IF NOT EXISTS product_id   TEXT;
ALTER TABLE quarry_crushing_entries ADD COLUMN IF NOT EXISTS product_name TEXT;

-- "Tons and cost by material" — the read this whole change exists to make
-- possible. Mirrors idx_qs_company_product on the sales side.
CREATE INDEX IF NOT EXISTS idx_qc_company_product ON quarry_crushing_entries(company_code, product_name);

-- ── SAFETY CENTER — the weekly tailgate and who has signed it ─────────────
-- One row per document the safety supervisor posts. The FILE itself lives in
-- object storage exactly like a job document does — the browser PUTs it to a
-- presigned URL minted by api/document-upload-url.js and only the metadata
-- lands here — so `storage_key` is the same shape of key api/lib/storage.js
-- builds everywhere else, under the 'safety' division.
--
-- Deliberately NOT a row in project_documents. That table is the job vault:
-- every read of it is scoped by project and filed through project_folders, and
-- a tailgate form belongs to a WEEK and a workforce rather than to a job. The
-- two would have had to be told apart on every query in both directions.
CREATE TABLE IF NOT EXISTS safety_documents (
    id            TEXT        PRIMARY KEY,
    company_code  TEXT        NOT NULL REFERENCES companies(code) ON DELETE CASCADE,
    title         TEXT        NOT NULL,
    description   TEXT,
    -- The Monday of the week this covers. The report groups and filters on it,
    -- and it is what makes "last week's tailgate" a question with an answer.
    week_of       DATE        NOT NULL,
    filename      TEXT        NOT NULL,
    content_type  TEXT,
    size_bytes    BIGINT      NOT NULL DEFAULT 0,
    storage_key   TEXT        NOT NULL,
    uploaded_by   TEXT,
    uploaded_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    -- Archiving hides a document from the crew's list and stops it counting
    -- against anyone. The signatures already collected stay exactly as they
    -- are: a signed acknowledgement is a record, not a display preference.
    archived_at   TIMESTAMPTZ,
    archived_by   TEXT
);

CREATE INDEX IF NOT EXISTS idx_safety_docs_company_week
    ON safety_documents(company_code, week_of DESC, uploaded_at DESC);
CREATE INDEX IF NOT EXISTS idx_safety_docs_live
    ON safety_documents(company_code, archived_at);
-- The registration guard reads this before it trusts a key the browser echoed
-- back, and the upload-relay endpoint reads it to refuse a write over a file
-- that is already somebody's signed document.
CREATE UNIQUE INDEX IF NOT EXISTS idx_safety_docs_key ON safety_documents(storage_key);

-- Left out of the Employee Sign Rate by a safety supervisor: a form posted to
-- try the Safety Center out, say, which the test signatures on it would
-- otherwise keep in the rate even once archived. Who and when are kept beside
-- it, because leaving a week out changes a figure people are judged by.
-- Nothing else reads it: the form, its signatures and the sign-off report are
-- exactly as they were. Idempotent, so an existing database picks the columns
-- up the next time run-schema runs.
ALTER TABLE safety_documents ADD COLUMN IF NOT EXISTS rate_excluded_at TIMESTAMPTZ;
ALTER TABLE safety_documents ADD COLUMN IF NOT EXISTS rate_excluded_by TEXT;

-- One row per person per document. The UNIQUE index is the whole point: a
-- signature is an assertion about one reader and one document, so a second
-- tap of the button cannot produce a second one, and the report can count
-- rows without deduplicating them.
--
-- What is kept is what makes the record stand up later: who, when, the name
-- they typed, the mark they drew, and the acknowledgement itself — held as a
-- column rather than implied by the row's existence, so the sentence the
-- laborer agreed to is recorded next to the fact that they agreed to it.
CREATE TABLE IF NOT EXISTS safety_signatures (
    id              BIGSERIAL   PRIMARY KEY,
    company_code    TEXT        NOT NULL REFERENCES companies(code) ON DELETE CASCADE,
    document_id     TEXT        NOT NULL REFERENCES safety_documents(id) ON DELETE CASCADE,
    -- NOT a cascade, and nullable for that reason. The point of this table is
    -- to be able to produce, later, the fact that a named person read a named
    -- document on a named date — and the moment that is most likely to be
    -- asked for is after they have left. ON DELETE CASCADE meant that clicking
    -- Remove in Manage Users silently destroyed every acknowledgement that
    -- person had ever made, which is the exact opposite of the guarantee.
    -- full_name, username and the statement are denormalised onto the row, so
    -- the record still reads correctly once the login behind it is gone.
    user_id         INTEGER     REFERENCES users(id) ON DELETE SET NULL,
    username        TEXT        NOT NULL,
    -- Typed in full by the signer. Not derived from the username: the username
    -- is a login, and what a signature is worth is that a person wrote their
    -- own name under a sentence they read.
    full_name       TEXT        NOT NULL,
    -- The drawn mark, as a PNG data URL, when they drew one. Optional — a
    -- typed name and the acknowledgement are the record; the drawing is what
    -- makes it look and feel like the paper form it replaces.
    signature_image TEXT,
    acknowledged    BOOLEAN     NOT NULL DEFAULT TRUE,
    -- The exact sentence agreed to, stored per signature. The wording on the
    -- page may be edited one day, and a record that then described itself with
    -- the NEW wording would be a record of something that never happened.
    statement       TEXT,
    signed_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    ip_address      TEXT,
    user_agent      TEXT
);

-- Applied after the table shipped with ON DELETE CASCADE, so they have to
-- reach a database that already has it — CREATE TABLE IF NOT EXISTS above
-- would skip them there. Both are no-ops on a database already in this shape.
ALTER TABLE safety_signatures ALTER COLUMN user_id DROP NOT NULL;
ALTER TABLE safety_signatures DROP CONSTRAINT IF EXISTS safety_signatures_user_id_fkey;
ALTER TABLE safety_signatures ADD  CONSTRAINT safety_signatures_user_id_fkey
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL;

-- One signature per person per document. Rows whose signer has since been
-- deleted carry a NULL user_id, and Postgres treats NULLs as distinct in a
-- unique index — which is right: there is no longer a person for them to
-- collide with, and nobody can sign again through a login that is gone.
CREATE UNIQUE INDEX IF NOT EXISTS idx_safety_sig_once
    ON safety_signatures(document_id, user_id);
CREATE INDEX IF NOT EXISTS idx_safety_sig_company_doc
    ON safety_signatures(company_code, document_id, signed_at);
CREATE INDEX IF NOT EXISTS idx_safety_sig_company_user
    ON safety_signatures(company_code, user_id, signed_at DESC);

-- ─────────────────────────────────────────────────
-- NIGHTLY BACKUP OF app_data  (api/cron/data-backup.js)
-- ─────────────────────────────────────────────────
-- A copy of every app_data record as each run found it, kept for 30 days.
-- In September a failed read saved empty turf lists over the real ones, and
-- nothing held an earlier copy that reached back far enough to restore them.
--
-- Every run is stamped with the instant it started. Its copies, its counts
-- and its alerts carry that stamp, so an alert's restore names the copy taken
-- alongside the counts it compared against.
--
-- One row per record per run it CHANGED in, so a record left alone for a
-- month is stored once. A record's state at any moment in the window is its
-- newest row at or before that moment. A record that disappears gets a row
-- with value_hash 'deleted' and no value. Pruning keeps each record's newest
-- row from before the window, because that is still its state at the
-- window's start, unless that row says the record was deleted.
CREATE TABLE IF NOT EXISTS app_data_snapshots (
    key               TEXT        NOT NULL,
    taken_at          TIMESTAMPTZ NOT NULL,
    company_code      TEXT        NOT NULL,
    value             JSONB,
    -- md5 of value::text, or 'deleted'. jsonb prints keys in a fixed order,
    -- so an unchanged record always hashes the same.
    value_hash        TEXT        NOT NULL,
    source_updated_at TIMESTAMPTZ,
    PRIMARY KEY (key, taken_at)
);

CREATE INDEX IF NOT EXISTS idx_app_data_snapshots_company
    ON app_data_snapshots (company_code, taken_at DESC);

-- How many entries each watched list held at each run. The check compares a
-- run's counts with the previous run's and emails when a list empties or
-- loses half of itself.
CREATE TABLE IF NOT EXISTS list_counts (
    company_code TEXT        NOT NULL,
    taken_at     TIMESTAMPTZ NOT NULL,
    measure      TEXT        NOT NULL,
    n            INTEGER     NOT NULL,
    PRIMARY KEY (company_code, taken_at, measure)
);

-- Alerts a run found but could not email. Later runs try them again, still
-- pointing at the copy they found, and give up after a week of tries.
CREATE TABLE IF NOT EXISTS list_alerts_pending (
    company_code TEXT        NOT NULL,
    found_at     TIMESTAMPTZ NOT NULL,
    since        TIMESTAMPTZ NOT NULL,
    drops        JSONB       NOT NULL,
    attempts     INTEGER     NOT NULL DEFAULT 1,
    last_error   TEXT,
    PRIMARY KEY (company_code, found_at)
);

-- One backup run at a time. A run takes the single row at its start and
-- gives it back at its end, and a run that finds it taken stops. A run that
-- dies holding it leaves it to go stale after five minutes.
CREATE TABLE IF NOT EXISTS data_backup_lock (
    id        INTEGER     PRIMARY KEY,
    holder    TEXT        NOT NULL,
    locked_at TIMESTAMPTZ NOT NULL
);

-- ─────────────────────────────────────────────────
-- VACATION ALLOWANCES (Manage System → Vacation)
-- ─────────────────────────────────────────────────
-- How many hours of vacation a login gets for a calendar year. The bank resets
-- every January 1: a year's hours are spent only by vacation dated in that
-- year, and nothing left over rolls into the next unless an admin puts it into
-- the next year's number.
--
-- Only the allowance is stored. What has been spent is worked out on every
-- read from timesheet_entries — vacation rows that are submitted or approved,
-- at the hours leaveHoursOf in api/lib/payroll-metrics.js reads off them — so
-- it is never a second figure that can drift from the first. Payroll denies a
-- request by deleting it, and the hours come back because the row is gone, an
-- edit to a request's hours is the new figure at once, and an un-approve leaves
-- them held. See api/vacation.js, which is the one place the arithmetic lives.
--
-- Per LOGIN, not per person: a login is what files a vacation row and owns it
-- (timesheet_entries.user_id), whereas the roster pairs logins with people by
-- matching names, and an answer that can change must not be what decides whose
-- bank a day comes out of. Deleting a login takes its timesheet history with
-- it, and its allowances go the same way.
--
-- No row means vacation is not tracked for that login and year, and nothing
-- anywhere shows a balance. Zero is a real answer: tracked, with no hours.
CREATE TABLE IF NOT EXISTS vacation_allowances (
    id                BIGSERIAL     PRIMARY KEY,
    company_code      TEXT          NOT NULL REFERENCES companies(code) ON DELETE CASCADE,
    user_id           INTEGER       NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    year              INTEGER       NOT NULL CHECK (year BETWEEN 2000 AND 2100),
    hours             NUMERIC(7,2)  NOT NULL CHECK (hours >= 0 AND hours <= 1000),
    set_by_user_id    INTEGER,
    set_by_name       TEXT,
    created_at        TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
    updated_at        TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
    UNIQUE (company_code, user_id, year)
);

CREATE INDEX IF NOT EXISTS idx_vacation_allowances_year
    ON vacation_allowances (company_code, year);

-- What the balance reads: one login's vacation rows in one year.
CREATE INDEX IF NOT EXISTS idx_ts_vacation
    ON timesheet_entries (company_code, user_id, work_date)
    WHERE entry_type = 'time_off' AND time_off_type = 'vacation';

-- ─────────────────────────────────────────────────
-- PROCUREMENT (Turf → Procurement tab)  api/procurement.js, api/supplier-contacts.js
-- ─────────────────────────────────────────────────
-- It sits here, ahead of the two Custom Reports sections, rather than at the
-- end of the file: scripts/test-custom-reports-sql.js reads everything from
-- the Custom Reporting v2 header to the end of the file as that section.
--
-- The material buy-out sheet a PM keeps per job: for each material on the
-- bid, when it is needed, how long the supplier takes, who it is coming from,
-- which quote and which PO, and whether it has been ordered and delivered.
-- It replaces an Excel sheet per job, so one row here is one line of that
-- sheet.
--
-- procurement_items: one row per material line on one job. Cost Code and Sub
-- Code are the bid's own codes — what the cost books to (cost code
-- "Stormwater", sub code "Geofabric") — and description is the sheet's
-- Material: what is bought, in the job's own words ("20/40 Mesh rubber crumb
-- infill" under the bid's "Infill Crumb Rubber"). Blank reads as the sub
-- code's name. One bid line can be bought as many materials, each a row.
-- api/procurement.js action=materials gathers the names across jobs, by sub
-- code, for the Material picker.
--   source 'bid'    the row was sent from a bid line by Send to Procurement.
--                   bid_item_id is that line, and bid_qty_at_send and
--                   bid_unit_at_send what the bid said when it was sent (or
--                   last acknowledged), so the page can say "bid changed"
--                   when the bid moves on without overwriting a takeoff
--                   quantity somebody typed.
--   source 'manual' added by hand ("+ Add Row", "+ Material"). bid_item_id is
--                   set when the codes were picked from a bid line.
-- cost_code and sub_code are a stored COPY. The page shows the live bid
-- line's codes whenever bid_item_id still resolves, and the copy only when
-- the line has gone from the bid.
--
-- No PO number is stored. po_id is the id of a PO the row was linked to by
-- hand (or by "Create PO from selected"), and the number is read from the PO
-- list when the page draws, so a renumbered PO never leaves a stale number
-- behind. po_id NULL with po_auto TRUE means "match a PO by job, codes and
-- vendor", po_id NULL with po_auto FALSE means somebody said "No PO".
-- date_ordered NULL likewise means "use the linked PO's date".
--
-- Saves are field by field (api/procurement.js PATCH sends only the cells
-- that changed), so two people editing different cells of one row never
-- undo each other. version goes up on every write, which is how the page's
-- poll notices a change.
--
-- project_id is plain TEXT with no foreign key, like project_documents: each
-- division keeps its own job list and paving and kiewit jobs live only in
-- app_data blobs. Nothing cascades when a job is deleted, so tracker.html
-- soft-deletes the job's rows itself.
--
-- Deleting is soft (deleted_at). The unique index on the bid line includes
-- deleted rows on purpose: a deleted bid row means "skipped, we are not
-- buying this", and sending the bid again must not bring it back as a new
-- row. Send to Procurement offers it as "removed earlier", and restoring it
-- clears deleted_at on the same row. The same index is what makes Send
-- idempotent: a double click, or two people sending one job at once, inserts
-- each bid line once and the rest DO NOTHING.
CREATE TABLE IF NOT EXISTS procurement_items (
  id TEXT PRIMARY KEY,
  company_code TEXT NOT NULL REFERENCES companies(code) ON DELETE CASCADE,
  division TEXT NOT NULL,
  project_id TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'manual',
  bid_item_id TEXT,
  cost_code TEXT NOT NULL DEFAULT '',
  sub_code TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  quantity NUMERIC,
  unit TEXT NOT NULL DEFAULT '',
  bid_qty_at_send NUMERIC,
  bid_unit_at_send TEXT,
  sca_status TEXT NOT NULL DEFAULT 'Pending',
  date_needed DATE,
  lead_time_days INTEGER,
  date_ordered DATE,
  date_delivered DATE,
  vendor TEXT NOT NULL DEFAULT '',
  quote_number TEXT NOT NULL DEFAULT '',
  contact TEXT NOT NULL DEFAULT '',
  email TEXT NOT NULL DEFAULT '',
  po_id TEXT,
  po_auto BOOLEAN NOT NULL DEFAULT TRUE,
  version INTEGER NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_by TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_by TEXT,
  deleted_at TIMESTAMPTZ,
  deleted_by TEXT
);

-- The CHECKs are dropped and added again rather than declared inline, so a
-- later change to a list (a fourth division, a fifth SCA status) is one edit
-- here that every database picks up on the next deploy.
ALTER TABLE procurement_items DROP CONSTRAINT IF EXISTS procurement_items_division_chk;
ALTER TABLE procurement_items ADD  CONSTRAINT procurement_items_division_chk
  CHECK (division IN ('turf','paving','kiewit','mansio'));
ALTER TABLE procurement_items DROP CONSTRAINT IF EXISTS procurement_items_source_chk;
ALTER TABLE procurement_items ADD  CONSTRAINT procurement_items_source_chk
  CHECK (source IN ('bid','manual'));
ALTER TABLE procurement_items DROP CONSTRAINT IF EXISTS procurement_items_sca_chk;
ALTER TABLE procurement_items ADD  CONSTRAINT procurement_items_sca_chk
  CHECK (sca_status IN ('Pending','Needed','Not Needed','Executed'));
ALTER TABLE procurement_items DROP CONSTRAINT IF EXISTS procurement_items_lead_time_chk;
ALTER TABLE procurement_items ADD  CONSTRAINT procurement_items_lead_time_chk
  CHECK (lead_time_days IS NULL OR lead_time_days BETWEEN 0 AND 3650);
-- A bid row always names its bid line. Without one it would fall outside the
-- unique index below, and the next Send would add the same line again.
ALTER TABLE procurement_items DROP CONSTRAINT IF EXISTS procurement_items_bid_line_chk;
ALTER TABLE procurement_items ADD  CONSTRAINT procurement_items_bid_line_chk
  CHECK (source <> 'bid' OR bid_item_id IS NOT NULL);

-- What the tab reads: one job's live rows.
CREATE INDEX IF NOT EXISTS idx_procurement_items_project
  ON procurement_items (company_code, division, project_id) WHERE deleted_at IS NULL;
-- One row per bid line per job, deleted rows included (see above).
CREATE UNIQUE INDEX IF NOT EXISTS uq_procurement_items_bid_line
  ON procurement_items (company_code, division, project_id, bid_item_id) WHERE source = 'bid';

-- supplier_contacts: the people at a supplier a PM orders from. Typed once on
-- a procurement row (Contact and Email) and remembered under that vendor, so
-- the next row offers them, and listed and edited on Admin → Suppliers.
--
-- Suppliers themselves are not rows anywhere: they are the name entries of
-- the division's lists blob (fct_lists suppliers), which have no ids. So a
-- contact belongs to a supplier by NAME, compared trimmed and without case,
-- and renaming a supplier on the Suppliers tab moves its contacts with it
-- (POST /api/supplier-contacts?action=rename).
--
-- email is not checked for shape: the sheets this replaces have phone
-- numbers in that column, and refusing them would only mean nobody saves
-- the contact. A contact needs a name or an email.
--
-- The unique indexes cover live rows only: one contact per email per
-- supplier, and, among contacts with no email, one per name. They are what
-- keeps two people saving the same new contact at the same moment from
-- making two of it.
CREATE TABLE IF NOT EXISTS supplier_contacts (
  id TEXT PRIMARY KEY,
  company_code TEXT NOT NULL REFERENCES companies(code) ON DELETE CASCADE,
  division TEXT NOT NULL,
  supplier_name TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  email TEXT NOT NULL DEFAULT '',
  phone TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_by TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_by TEXT,
  deleted_at TIMESTAMPTZ,
  deleted_by TEXT
);
ALTER TABLE supplier_contacts DROP CONSTRAINT IF EXISTS supplier_contacts_division_chk;
ALTER TABLE supplier_contacts ADD  CONSTRAINT supplier_contacts_division_chk
  CHECK (division IN ('turf','paving','kiewit','mansio'));
ALTER TABLE supplier_contacts DROP CONSTRAINT IF EXISTS supplier_contacts_name_or_email_chk;
ALTER TABLE supplier_contacts ADD  CONSTRAINT supplier_contacts_name_or_email_chk
  CHECK (name <> '' OR email <> '');
CREATE INDEX IF NOT EXISTS idx_supplier_contacts_supplier
  ON supplier_contacts (company_code, division, lower(supplier_name)) WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_supplier_contacts_email
  ON supplier_contacts (company_code, division, lower(supplier_name), lower(email)) WHERE deleted_at IS NULL AND email <> '';
CREATE UNIQUE INDEX IF NOT EXISTS uq_supplier_contacts_name
  ON supplier_contacts (company_code, division, lower(supplier_name), lower(name)) WHERE deleted_at IS NULL AND email = '';

-- ─────────────────────────────────────────────────
-- CUSTOM REPORTS (Analytics → Custom Reporting)  api/custom-reports.js
-- ─────────────────────────────────────────────────
-- A report a PM builds for himself from a division's own data — which jobs,
-- which dates, which sections and which columns — and saves under a name so
-- next week's update is one click instead of an afternoon. The point of most
-- of them is what they leave OUT: the customer gets quantities and progress,
-- not what the work cost us.
--
-- Only the recipe is stored. `definition` is the builder's JSON (sections,
-- columns, dates, header text, and the job ids when they are saved with the
-- report); every figure on the page is worked out in the browser from the
-- division's data at the moment the report is run, so a saved report never
-- goes stale and never holds a number nobody can trace.
--
-- visibility: 'private' is the owner's alone. 'shared' is a division template
-- everyone in the division can run, and only an admin or level3 there may
-- create, change or delete one. A private report of someone else's is not
-- visible to anybody else, admins included — it is his working copy.
--
-- kind and customer_safe are both derived from `definition` by the API, never
-- taken from the browser: 'report' when the definition saves specific jobs,
-- 'template' when the jobs are picked at run time; customer_safe is false once
-- the definition switches internal data on, so the list can badge the ones
-- that must not go to a customer.
--
-- version is the optimistic lock. Every save sends the version it opened and
-- the UPDATE matches on it, so two people saving the same shared template
-- cannot silently overwrite each other — the second is told and shown theirs.
--
-- Deleting is soft: deleted_at is set and the row waits 30 days in Recently
-- Deleted, where it can be restored. Rows deleted more than 90 days ago are
-- removed for good the next time anyone in that division deletes a report.
--
-- The unique indexes keep one LIVE shared template per name per division and
-- one live private report per name per owner, compared trimmed and without
-- case, so "Weekly Update" and " weekly update" are the same name. Deleted
-- rows are outside both, which is why restoring can collide with a live row.
-- ─────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS custom_reports (
    id                  BIGSERIAL PRIMARY KEY,
    company_code        TEXT        NOT NULL REFERENCES companies(code) ON DELETE CASCADE,
    division            TEXT        NOT NULL CHECK (division IN ('turf','paving','kiewit','mansio')),
    name                TEXT        NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 120),
    description         TEXT,
    visibility          TEXT        NOT NULL DEFAULT 'private' CHECK (visibility IN ('private','shared')),
    kind                TEXT        NOT NULL DEFAULT 'template' CHECK (kind IN ('template','report')),
    definition          JSONB       NOT NULL DEFAULT '{}'::jsonb,
    customer_safe       BOOLEAN     NOT NULL DEFAULT TRUE,
    version             INTEGER     NOT NULL DEFAULT 1,
    -- Who made it. Kept when a shared template is made private again, so it
    -- goes back to its author rather than to whoever un-shared it.
    owner_user_id       INTEGER     NOT NULL,
    owner_username      TEXT,
    updated_by_user_id  INTEGER,
    updated_by_username TEXT,
    last_run_at         TIMESTAMPTZ,
    run_count           INTEGER     NOT NULL DEFAULT 0,
    deleted_at          TIMESTAMPTZ,
    deleted_by_username TEXT,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- The division CHECK above is declared inline, so CREATE TABLE IF NOT EXISTS
-- leaves a database that already has the table on its old list. Dropped and
-- added again under the name Postgres gave the inline one, so a division added
-- to the list (Kiewit Mansio, December 2026) reaches every database on the
-- next deploy.
ALTER TABLE custom_reports DROP CONSTRAINT IF EXISTS custom_reports_division_check;
ALTER TABLE custom_reports ADD  CONSTRAINT custom_reports_division_check
  CHECK (division IN ('turf','paving','kiewit','mansio'));

-- The list the tab opens on: a division's live reports, newest change first.
CREATE INDEX IF NOT EXISTS idx_custom_reports_list ON custom_reports(company_code, division, updated_at DESC) WHERE deleted_at IS NULL;
-- One live shared template per name per division, one live private report per
-- name per owner.
CREATE UNIQUE INDEX IF NOT EXISTS uq_custom_reports_shared_name  ON custom_reports(company_code, division, lower(btrim(name))) WHERE deleted_at IS NULL AND visibility = 'shared';
CREATE UNIQUE INDEX IF NOT EXISTS uq_custom_reports_private_name ON custom_reports(company_code, division, owner_user_id, lower(btrim(name))) WHERE deleted_at IS NULL AND visibility = 'private';

-- One row per time a custom report was printed, emailed or downloaded as a
-- spreadsheet: which jobs, which dates, to whom, and whether internal figures
-- were on it. This is what answers "what did we send the owner on the 14th,
-- and did it have our costs on it?" — so the definition is snapshotted here as
-- it was sent, and the names of the jobs with it, because the report may be
-- edited or deleted since and a job renamed.
--
-- report_id is SET NULL rather than cascaded when a report is purged: the
-- history of what went out outlives the recipe that produced it.
CREATE TABLE IF NOT EXISTS custom_report_runs (
    id                BIGSERIAL PRIMARY KEY,
    report_id         BIGINT      REFERENCES custom_reports(id) ON DELETE SET NULL,
    company_code      TEXT        NOT NULL REFERENCES companies(code) ON DELETE CASCADE,
    division          TEXT        NOT NULL,
    report_name       TEXT        NOT NULL,
    action            TEXT        NOT NULL CHECK (action IN ('print','email','excel')),
    project_ids       JSONB       NOT NULL DEFAULT '[]'::jsonb,
    project_names     JSONB       NOT NULL DEFAULT '[]'::jsonb,
    date_from         DATE,
    date_to           DATE,
    recipients        JSONB       NOT NULL DEFAULT '[]'::jsonb,
    subject           TEXT,
    included_internal BOOLEAN     NOT NULL DEFAULT FALSE,
    definition        JSONB       NOT NULL DEFAULT '{}'::jsonb,
    run_by_user_id    INTEGER,
    run_by_username   TEXT,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_custom_report_runs_company ON custom_report_runs(company_code, division, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_custom_report_runs_report  ON custom_report_runs(report_id, created_at DESC);
-- Logging is limited per user per minute (api/lib/custom-report-runs.js), and
-- that check reads this. Definition snapshots over two years old are emptied
-- as new runs come in; the partial index keeps that search to the rows still
-- holding one.
CREATE INDEX IF NOT EXISTS idx_custom_report_runs_user     ON custom_report_runs(company_code, run_by_user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_custom_report_runs_snapshot ON custom_report_runs(company_code, division, created_at) WHERE definition <> '{}'::jsonb;

-- ─────────────────────────────────────────────────
-- CUSTOM REPORTING V2  (contacts, branding, send archive, schedules, AI builder)
-- ─────────────────────────────────────────────────
-- What Custom Reporting v2 adds on top of the CUSTOM REPORTS section above.
-- Every statement is idempotent and additive, so the file can be re-run on a
-- database that already has it, or on one that has only the section above.
-- The one exception is report_contacts' division list, dropped and added again
-- after its table so a database made before a division joined the list takes it.
--
-- report_contacts: the customer people a job's reports go to. A row belongs
-- to one job (project_id) or to every job of one client (client_key, the
-- client name trimmed and lower-cased by api/report-contacts.js). project_id
-- has no foreign key because paving and kiewit jobs live only in app_data
-- blobs. Deleting is soft, and the unique index covers live rows only, so an
-- address removed by mistake can simply be added again. auto_add says the
-- Email modal and job-contact schedules pre-fill it.
CREATE TABLE IF NOT EXISTS report_contacts (
  id BIGSERIAL PRIMARY KEY,
  company_code TEXT NOT NULL REFERENCES companies(code) ON DELETE CASCADE,
  division TEXT NOT NULL CHECK (division IN ('turf','paving','kiewit','mansio')),
  project_id TEXT,
  client_key TEXT,
  client_name TEXT,
  name TEXT,
  title TEXT,
  organization TEXT,
  email TEXT NOT NULL,
  phone TEXT,
  role TEXT,
  auto_add BOOLEAN NOT NULL DEFAULT TRUE,
  created_by_user_id INTEGER,
  created_by_username TEXT,
  updated_by_username TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_at TIMESTAMPTZ,
  CHECK (project_id IS NOT NULL OR client_key IS NOT NULL)
);
-- The division CHECK is inline above, so it is dropped and added again by the
-- name Postgres gave it, as custom_reports' is: a database that already has
-- the table then takes a division added to the list.
ALTER TABLE report_contacts DROP CONSTRAINT IF EXISTS report_contacts_division_check;
ALTER TABLE report_contacts ADD  CONSTRAINT report_contacts_division_check
  CHECK (division IN ('turf','paving','kiewit','mansio'));
CREATE UNIQUE INDEX IF NOT EXISTS uq_report_contacts_live ON report_contacts (company_code, division, COALESCE(project_id,''), COALESCE(client_key,''), lower(email)) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_report_contacts_project ON report_contacts (company_code, division, project_id) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_report_contacts_client ON report_contacts (company_code, division, client_key) WHERE deleted_at IS NULL;

-- company_branding: the name and logo on the masthead of a customer report,
-- and the contact line in its footer. The '' division row is the company
-- default (api/company/branding.js). The logo is a small PNG or JPEG kept
-- inline as base64, because the PDF renderer and the print window can only
-- show data: images, and its size is checked by the API before it is stored.
CREATE TABLE IF NOT EXISTS company_branding (
  company_code TEXT NOT NULL REFERENCES companies(code) ON DELETE CASCADE,
  division TEXT NOT NULL DEFAULT '',
  display_name TEXT,
  logo_mime TEXT CHECK (logo_mime IS NULL OR logo_mime IN ('image/png','image/jpeg')),
  logo_base64 TEXT,
  logo_width INTEGER,
  logo_height INTEGER,
  phone TEXT,
  email TEXT,
  website TEXT,
  address TEXT,
  report_footer TEXT,
  updated_by_user_id INTEGER,
  updated_by_username TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (company_code, division)
);

-- custom_report_run_archives: the HTML that was actually emailed, gzipped and
-- base64-encoded, one row per emailed run. It is what Customer History opens
-- when somebody asks to see exactly what went to the owner. Prints and
-- downloads are not archived. Rows older than two years are pruned as new
-- runs come in, the same as the definition snapshots.
CREATE TABLE IF NOT EXISTS custom_report_run_archives (
  run_id BIGINT PRIMARY KEY REFERENCES custom_report_runs(id) ON DELETE CASCADE,
  company_code TEXT NOT NULL,
  html_gzip_b64 TEXT NOT NULL,
  html_bytes INTEGER NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_cr_run_archives_company ON custom_report_run_archives (company_code, created_at);

-- The run log learns how a send started (run_kind is user, schedule,
-- send_now or resend), which schedule sent it and which run a resend
-- repeated. The GIN index serves the per-job history, which asks for the
-- runs whose project_ids contain one job id.
ALTER TABLE custom_report_runs ADD COLUMN IF NOT EXISTS run_kind TEXT NOT NULL DEFAULT 'user';
ALTER TABLE custom_report_runs ADD COLUMN IF NOT EXISTS schedule_id BIGINT;
ALTER TABLE custom_report_runs ADD COLUMN IF NOT EXISTS resent_from_run_id BIGINT;
CREATE INDEX IF NOT EXISTS idx_custom_report_runs_projects ON custom_report_runs USING GIN (project_ids);

-- Scheduled custom reports ride on report_schedules. custom_report_id points
-- at the saved report, emails holds extra addresses beyond the groups,
-- use_job_contacts sends to each job's saved contacts, and jobs_mode says
-- which jobs a run covers. A schedule whose report is purged keeps its row
-- with no report, and the runner says so plainly.
ALTER TABLE report_schedules ADD COLUMN IF NOT EXISTS custom_report_id BIGINT REFERENCES custom_reports(id) ON DELETE SET NULL;
ALTER TABLE report_schedules ADD COLUMN IF NOT EXISTS emails JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE report_schedules ADD COLUMN IF NOT EXISTS use_job_contacts BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE report_schedules ADD COLUMN IF NOT EXISTS jobs_mode TEXT;
CREATE INDEX IF NOT EXISTS idx_report_schedules_custom ON report_schedules (custom_report_id) WHERE custom_report_id IS NOT NULL;
ALTER TABLE report_schedule_runs ADD COLUMN IF NOT EXISTS report_name TEXT;

-- report_builder_usage: the AI report builder's daily turn count per user,
-- the cap api/ai/report-builder.js enforces. Nothing of what was asked is
-- kept, only the count.
CREATE TABLE IF NOT EXISTS report_builder_usage (
  company_code TEXT NOT NULL,
  user_id INTEGER NOT NULL,
  day DATE NOT NULL,
  turns INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (company_code, user_id, day)
);

-- ─────────────────────────────────────────────────
-- EQUIPMENT REGISTER, RENAMES AND OLD NAMES
-- Every record of a machine points at it by name (daily_tracking.equipment,
-- timesheet_entries.equipment_used, a job's assigned_equipment, the quarry's
-- day list), so a machine is renamed everywhere at once or its history splits
-- in two. api/equipment-rename.js does that from the equipment register, the
-- sheet that gives each machine its new name and its VIN. See
-- api/lib/equipment-rename.js.
-- ─────────────────────────────────────────────────

-- The register itself: one row per machine. unit_key is the VIN when the
-- sheet gives one, so a later import that corrects a machine's name updates
-- the same machine, and 'name:' plus its name otherwise. app_names holds the
-- names each division's list called it before, as division to name.
CREATE TABLE IF NOT EXISTS equipment_units (
  id                      BIGSERIAL PRIMARY KEY,
  company_code            TEXT NOT NULL REFERENCES companies(code) ON DELETE CASCADE,
  unit_key                TEXT NOT NULL,
  name                    TEXT NOT NULL,
  vin                     TEXT,
  make                    TEXT,
  model                   TEXT,
  type                    TEXT,
  model_year              INTEGER,
  home_division           TEXT,
  moves_between_divisions BOOLEAN NOT NULL DEFAULT FALSE,
  status                  TEXT,
  ownership               TEXT,
  internal_rate           NUMERIC(14,4),
  annual_payment          NUMERIC(14,2),
  annual_depreciation     NUMERIC(14,2),
  annual_insurance        NUMERIC(14,2),
  annual_registration     NUMERIC(14,2),
  annual_other            NUMERIC(14,2),
  in_service_date         TEXT,
  purchase_price          NUMERIC(14,2),
  fuel_truck_number       TEXT,
  app_names               JSONB NOT NULL DEFAULT '{}'::jsonb,
  notes                   TEXT,
  updated_by              TEXT,
  updated_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (company_code, unit_key)
);
CREATE INDEX IF NOT EXISTS idx_equipment_units_company ON equipment_units(company_code);
-- The odometer reading the sheet gives (trucks, pickups), as of the last time
-- it was applied (updated_at).
ALTER TABLE equipment_units ADD COLUMN IF NOT EXISTS odometer_miles NUMERIC(12,1);

-- One rename, as it was applied: each division's map of old name (case and
-- spacing folded) to new name, the old names as the lists spelled them, and
-- how many records each place had renamed. An undo is a batch of its own,
-- the maps turned around, pointing at the batch it undoes.
CREATE TABLE IF NOT EXISTS equipment_rename_batches (
  id          BIGSERIAL PRIMARY KEY,
  company_code TEXT NOT NULL REFERENCES companies(code) ON DELETE CASCADE,
  kind        TEXT NOT NULL DEFAULT 'rename' CHECK (kind IN ('rename', 'undo', 'tie')),
  divisions   JSONB NOT NULL DEFAULT '[]'::jsonb,
  maps        JSONB NOT NULL,
  originals   JSONB NOT NULL DEFAULT '{}'::jsonb,
  counts      JSONB NOT NULL DEFAULT '{}'::jsonb,
  undoes      BIGINT,
  undone_by   BIGINT,
  applied_by  TEXT,
  applied_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_equipment_rename_batches_company ON equipment_rename_batches(company_code, id DESC);
-- What applying the sheet did to each division's equipment list, by division:
-- the machines it installed (the rule every later save of the list is kept
-- to), the names it took off, the machines it added and the entries it
-- changed. NULL for a rename made before lists were installed, and for an undo.
ALTER TABLE equipment_rename_batches ADD COLUMN IF NOT EXISTS lists JSONB;

-- What each rename changed, as it was just before: the whole value of each
-- app_data record it rewrote, and the renamed columns of each table row
-- (source names the table and column). Copied in the rename's own
-- transaction, so there is a copy of everything it changed or it changed
-- nothing. For restoring by hand: Undo renames back instead, which keeps
-- every edit made since.
CREATE TABLE IF NOT EXISTS equipment_rename_backup (
  batch_id     BIGINT NOT NULL REFERENCES equipment_rename_batches(id) ON DELETE CASCADE,
  company_code TEXT NOT NULL,
  source       TEXT NOT NULL,
  row_key      TEXT NOT NULL,
  before       JSONB,
  PRIMARY KEY (batch_id, source, row_key)
);

-- The old names a rename left behind, per division. A tab left open since
-- before the rename, or a timesheet filed off last week's picker, still sends
-- an old name, and every write path renames it through this table on the way
-- in, so an old name cannot come back. old_norm is the old name with case and
-- spacing folded.
CREATE TABLE IF NOT EXISTS equipment_aliases (
  company_code TEXT NOT NULL REFERENCES companies(code) ON DELETE CASCADE,
  division     TEXT NOT NULL,
  old_norm     TEXT NOT NULL,
  old_name     TEXT NOT NULL,
  new_name     TEXT NOT NULL,
  batch_id     BIGINT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (company_code, division, old_norm)
);

-- Tying past hours to machines, job by job. Before the register, several
-- machines were entered under one generic name ("Pickup", "Lowboy"); a
-- foreman knows which one was on which job. A tie batch (kind 'tie', its
-- ties by division in `ties`: [{ k: old name folded, j: job, v: machine,
-- name: old name }]) moves a job's entries under the name onto the machine.
ALTER TABLE equipment_rename_batches ADD COLUMN IF NOT EXISTS ties JSONB;
ALTER TABLE equipment_rename_batches DROP CONSTRAINT IF EXISTS equipment_rename_batches_kind_check;
ALTER TABLE equipment_rename_batches ADD CONSTRAINT equipment_rename_batches_kind_check CHECK (kind IN ('rename', 'undo', 'tie'));

-- What a tie left behind: on this job, this generic name is this machine. A
-- tab still open with the generic name on the job saves the machine instead.
CREATE TABLE IF NOT EXISTS equipment_job_aliases (
  company_code TEXT NOT NULL REFERENCES companies(code) ON DELETE CASCADE,
  division     TEXT NOT NULL,
  job_id       TEXT NOT NULL,
  old_norm     TEXT NOT NULL,
  old_name     TEXT,
  new_name     TEXT NOT NULL,
  batch_id     BIGINT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (company_code, division, job_id, old_norm)
);

-- The machine picked for a generic name on a job, saved pick by pick while
-- the foremen are called, until the picks are applied.
CREATE TABLE IF NOT EXISTS equipment_tie_picks (
  company_code TEXT NOT NULL REFERENCES companies(code) ON DELETE CASCADE,
  division     TEXT NOT NULL,
  old_norm     TEXT NOT NULL,
  job_id       TEXT NOT NULL,
  old_name     TEXT,
  to_name      TEXT NOT NULL,
  updated_by   TEXT,
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (company_code, division, old_norm, job_id)
);

-- MATHIS MAKES A DOCUMENT (C): a draft PDF, Excel, CSV or Word file made in
-- the chat from the turn's own records, at the asker's level
-- (api/lib/doc-make.js). Only its maker reads it, for 24 hours, and only
-- while their access still covers what it was made from (made_keys judged
-- as their own answer, and access_mark too when keys_tracked is false: a
-- draft made on a preview or from an earlier answer with no keys). The
-- bytes are in parts and the text the maker wrote beside them, so saving
-- never reads the file again. Separate tables, not a library status, so no
-- library read has to learn to skip drafts. One draft per turn (turn_id).
-- The sweep (api/cron/mathis-actions-sweep.js) deletes expired drafts, and
-- deleting the conversation deletes its drafts. Final before the first
-- push: a later column comes by ALTER TABLE, never by editing this CREATE.
-- Kept before the library section, which stays the file's last
-- (scripts/test-mathis-library.js).
CREATE TABLE IF NOT EXISTS mathis_made_drafts (
  id              BIGSERIAL   PRIMARY KEY,
  company_code    TEXT        NOT NULL REFERENCES companies(code) ON DELETE CASCADE,
  owner_id        INTEGER     NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  thread_id       BIGINT      NOT NULL REFERENCES mathis_threads(id) ON DELETE CASCADE,
  turn_id         TEXT        NOT NULL,
  format          TEXT        NOT NULL,
  title           TEXT        NOT NULL,
  filename        TEXT        NOT NULL,
  content_type    TEXT        NOT NULL,
  size_bytes      BIGINT      NOT NULL,
  sha256          TEXT        NOT NULL,
  part_count      INTEGER     NOT NULL,
  text_chars      INTEGER     NOT NULL DEFAULT 0,
  made_from_tier  TEXT        NOT NULL,
  made_keys       JSONB       NOT NULL,
  keys_tracked    BOOLEAN     NOT NULL DEFAULT FALSE,
  access_mark     TEXT,
  for_outside     BOOLEAN     NOT NULL DEFAULT FALSE,
  pages           INTEGER,
  row_count       INTEGER,
  held_count      INTEGER     NOT NULL DEFAULT 0,
  unknown_count   INTEGER     NOT NULL DEFAULT 0,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at      TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS mathis_made_draft_parts (
  draft_id      BIGINT      NOT NULL REFERENCES mathis_made_drafts(id) ON DELETE CASCADE,
  company_code  TEXT        NOT NULL,
  part_no       INTEGER     NOT NULL,
  bytes         BYTEA       NOT NULL,
  PRIMARY KEY (draft_id, part_no)
);

CREATE TABLE IF NOT EXISTS mathis_made_draft_text (
  draft_id      BIGINT      NOT NULL REFERENCES mathis_made_drafts(id) ON DELETE CASCADE,
  company_code  TEXT        NOT NULL,
  chunk_no      INTEGER     NOT NULL,
  text          TEXT        NOT NULL,
  PRIMARY KEY (draft_id, chunk_no)
);

CREATE UNIQUE INDEX IF NOT EXISTS mathis_made_drafts_turn_idx
  ON mathis_made_drafts (company_code, owner_id, turn_id);

CREATE INDEX IF NOT EXISTS mathis_made_drafts_live_idx
  ON mathis_made_drafts (company_code, owner_id, expires_at);

-- The card's own lines (made from what, what an outside file left out,
-- prices left out), so a retried request gets the same card.
ALTER TABLE mathis_made_drafts
  ADD COLUMN IF NOT EXISTS card_notes JSONB;

-- The day's count of drafts made, beside the day's turns (50 a day).
ALTER TABLE mathis_usage
  ADD COLUMN IF NOT EXISTS made_drafts INTEGER NOT NULL DEFAULT 0;

-- The day's count of name lookups for tagging people on a library file
-- (api/lib/mathis-tags.js, 200 a day), counted in the same statement that
-- checks the day's limit.
ALTER TABLE mathis_usage
  ADD COLUMN IF NOT EXISTS tag_lookups INTEGER NOT NULL DEFAULT 0;

-- Each confirmed change of tags on a library file (api/lib/mathis-tags.js),
-- one row an attempt, written in the same statement that checks the hour's
-- limit: `counted` is what it counts toward the 30 an hour (the people a tag
-- or a put-back names, a removal counts 0), `ref` the change card it came
-- from, so a card cut off after its change was saved still reads as done.
-- A login deleted takes its rows with it; each login's rows older than 7
-- days are cleared as it writes new ones.
CREATE TABLE IF NOT EXISTS mathis_tag_changes (
    id            BIGSERIAL    PRIMARY KEY,
    company_code  TEXT         NOT NULL REFERENCES companies(code) ON DELETE CASCADE,
    user_id       INTEGER      NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    doc_id        BIGINT       NOT NULL,
    counted       INTEGER      NOT NULL DEFAULT 0,
    ref           TEXT,
    created_at    TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

-- The hour's count for one login.
CREATE INDEX IF NOT EXISTS idx_mathis_tag_changes_user
  ON mathis_tag_changes (company_code, user_id, created_at);

-- A change card's attempt, read when the card is settled.
CREATE INDEX IF NOT EXISTS idx_mathis_tag_changes_ref
  ON mathis_tag_changes (ref)
  WHERE ref IS NOT NULL;

-- Truck tickets set aside: a row of the second copy (trucking_entries) that
-- no stored list held, taken away by a ticket save's mirror sync, is kept
-- here whole first (api/lib/linked-entries.js syncMirrorAt, reason
-- 'left-on-write'), with the list's saved time: the way back, if one is ever
-- needed. Nothing sweeps it. Additive only, safe to apply as often as a
-- deploy likes.
-- The primary key's leading columns serve the lookups by company, division
-- and id, so no other index.
CREATE TABLE IF NOT EXISTS trucking_entries_cleared (
    company_code   TEXT        NOT NULL REFERENCES companies(code) ON DELETE CASCADE,
    division       TEXT        NOT NULL,
    id             TEXT        NOT NULL,
    entry          JSONB       NOT NULL,
    list_saved_at  TIMESTAMPTZ,
    cleared_at     TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    cleared_by     TEXT,
    reason         TEXT        NOT NULL DEFAULT 'leftover',
    PRIMARY KEY (company_code, division, id, cleared_at)
);

-- ── Kiewit's 4-hour minimum (2026-12-29) ──────────────────────────────────
-- In Kiewit Pinetree and Kiewit Mansio a machine that runs less than 4 hours
-- in a day is charged 4. Each row this view gives is the one daily entry that
-- carries a machine-day's top-up: dem_min_hours more hours, priced at that
-- entry's own equip_unit_cost, which the SQL readers add to its equipment cost
-- (they LEFT JOIN this view on dem_row_id, dem_company_code and dem_division;
-- every column is named dem_ so none shadows a daily_tracking column a reader
-- names bare). Nothing is stored: worked out from daily_tracking at each read.
-- The rule (api/lib/equipment-day-minimum.js holds it in JS, and
-- kiewit-pinetree.html in the page; scripts/test-equipment-day-minimum-sql.js
-- holds the three equal):
--   a day = one machine (name with case and spacing folded) on one date in
--   one division, its hours on every job added up; above 0 and under 4 it is
--   topped up to 4 on the entry with the most hours on the job with the most
--   hours that day (ties: job id, then entry id, in byte order). Pickups
--   (by name, "Pickup"/"Pick-up": the owner's call of 2026-12-29, their hours
--   are the drive to the site and back) are charged the hours they ran, and
--   Trucking keeps its own pricing: job class Trucking, a payroll haul's
--   "Haul - " field type, and a payroll row naming a Tri-Axle or Lowboy are
--   left out.
--   Entries of a job whose record was deleted are left out.
-- Every level of the view partitions by company_code and division first, so
-- a reader's company and division reach the scan of daily_tracking.
CREATE OR REPLACE VIEW daily_equip_minimum AS
SELECT d.row_id AS dem_row_id, d.company_code AS dem_company_code, d.division AS dem_division,
       d.date AS dem_date, d.machine AS dem_machine,
       d.ran_hours AS dem_ran_hours, (4 - d.ran_hours) AS dem_min_hours
FROM (
  SELECT c.*,
         ROW_NUMBER() OVER (PARTITION BY c.company_code, c.division, c.date, c.machine
                            ORDER BY (c.hrs > 0) DESC, c.job_hours DESC, c.project_id COLLATE "C",
                                     c.hrs DESC, c.row_id COLLATE "C") AS rk
  FROM (
    SELECT b.*,
           SUM(b.hrs) OVER (PARTITION BY b.company_code, b.division, b.date, b.machine) AS ran_hours,
           SUM(b.hrs) OVER (PARTITION BY b.company_code, b.division, b.date, b.machine, b.project_id) AS job_hours
    FROM (
      SELECT dt.row_id, dt.company_code, dt.division, dt.date, dt.project_id,
             lower(btrim(regexp_replace(dt.equipment, '\s+', ' ', 'g'))) AS machine,
             COALESCE(dt.equip_hours, 0) AS hrs
      FROM daily_tracking dt
      WHERE dt.division IN ('kiewit', 'mansio')
        AND btrim(regexp_replace(COALESCE(dt.equipment, ''), '\s+', ' ', 'g')) <> ''
        AND dt.equipment !~* '\mpick\s*-?\s*ups?\M'
        AND lower(btrim(COALESCE(dt.job_class, ''))) <> 'trucking'
        AND COALESCE(dt.field_type, '') !~* '^\s*haul\s*[—–-]\s'
        AND NOT ((dt.timesheet_entry_id IS NOT NULL OR COALESCE(dt.row_id, '') ~ '^ts[0-9]+-')
                 AND dt.equipment ~* 'low[\s-]?boy|\mtri[\s-]?axle')
        AND NOT EXISTS (
              SELECT 1 FROM app_data a
              WHERE a.key = dt.company_code || ':'
                            || (CASE dt.division WHEN 'mansio' THEN 'fct_mansio_project_' ELSE 'fct_kiewit_project_' END)
                            || dt.project_id
                AND (a.value IS NULL OR jsonb_typeof(a.value) = 'null'))
    ) b
  ) c
) d
WHERE d.rk = 1 AND d.hrs > 0 AND d.ran_hours > 0 AND d.ran_hours < 4;

-- ─────────────────────────────────────────────────
-- KIEWIT OPERATOR RATE (the owner's rule, 2026-12-29; api/lib/operator-rate.js)
--
-- In Kiewit Pinetree and Kiewit Mansio an entry where the employee ran a
-- machine other than a pickup is charged at $75 an hour, whatever their own
-- rate, and the entries already stored take it too. The pages, the row API
-- and payroll store 75 on such entries from now on; this sets every one
-- already stored that has labour hours, on each deploy (a no-op once they
-- are, and it puts right any an older tab saved meanwhile). An operator
-- entry: an employee named; a machine named that is not a pickup by its
-- name; not travel (the word in the sub code or cost code, or the field
-- type Travel: the drive keeps its travel rate); not a haul ("Haul — …":
-- the truck's rate pays the driver, their labour stays 0).
--
-- The rate each entry had before is kept, the first time it is changed, in
-- daily_operator_rate_backup. To put them back:
--   UPDATE daily_tracking d SET rate = b.old_rate, updated_at = NOW()
--     FROM daily_operator_rate_backup b WHERE d.row_id = b.row_id;
-- (and take the rule out of api/lib/operator-rate.js first, or the next save
-- and deploy set them to 75 again).
CREATE TABLE IF NOT EXISTS daily_operator_rate_backup (
  row_id        TEXT PRIMARY KEY,
  company_code  TEXT NOT NULL,
  division      TEXT NOT NULL,
  old_rate      NUMERIC(14,4),
  changed_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- One statement: the rows to change are read once (src); the old rates are
-- kept (keep) and the rows set from that same reading. A row already kept
-- keeps its first old rate (ON CONFLICT DO NOTHING).
WITH src AS (
  SELECT dt.row_id, dt.company_code, dt.division, dt.rate
  FROM daily_tracking dt
  WHERE dt.division IN ('kiewit', 'mansio')
    AND dt.row_id IS NOT NULL
    AND COALESCE(dt.labor_hours, 0) > 0
    AND COALESCE(dt.employee, '') ~ '\S'
    AND COALESCE(dt.equipment, '') ~ '\S'
    AND COALESCE(dt.equipment, '') !~* '\mpick\s*-?\s*ups?\M'
    AND COALESCE(dt.sub_code, '') !~* '\mtravel\M'
    AND COALESCE(dt.cost_code, '') !~* '\mtravel\M'
    AND lower(btrim(COALESCE(dt.field_type, ''))) <> 'travel'
    AND COALESCE(dt.field_type, '') !~* '^\s*haul\s*[—–-]\s+\S'
    AND dt.rate IS DISTINCT FROM 75
), keep AS (
  INSERT INTO daily_operator_rate_backup (row_id, company_code, division, old_rate)
  SELECT row_id, company_code, division, rate FROM src
  ON CONFLICT (row_id) DO NOTHING
)
UPDATE daily_tracking d
   SET rate = 75, updated_at = NOW()
  FROM src
 WHERE d.row_id = src.row_id;

-- And the other way: an entry held at 75 here (its old rate kept) that is
-- no longer an operator's, because its machine was renamed to a pickup (the
-- register's Type changed to Pickup) or for any other reason, and is still
-- at 75, goes back to the rate kept for it, and the kept rate goes. A rename
-- does this for the entries it renames in its own transaction
-- (api/lib/operator-rate.js renameStatements); this catches the rest.
WITH back AS (
  SELECT b.row_id, b.company_code, b.division, b.old_rate
  FROM daily_operator_rate_backup b
  JOIN daily_tracking dt
    ON dt.row_id = b.row_id AND dt.company_code = b.company_code AND dt.division = b.division
  WHERE dt.rate = 75
    AND NOT (COALESCE(dt.employee, '') ~ '\S'
             AND COALESCE(dt.equipment, '') ~ '\S'
             AND COALESCE(dt.equipment, '') !~* '\mpick\s*-?\s*ups?\M'
             AND COALESCE(dt.sub_code, '') !~* '\mtravel\M'
             AND COALESCE(dt.cost_code, '') !~* '\mtravel\M'
             AND lower(btrim(COALESCE(dt.field_type, ''))) <> 'travel'
             AND COALESCE(dt.field_type, '') !~* '^\s*haul\s*[—–-]\s+\S')
), put AS (
  UPDATE daily_tracking d
     SET rate = back.old_rate, updated_at = NOW()
    FROM back
   WHERE d.row_id = back.row_id AND d.company_code = back.company_code AND d.division = back.division
     AND d.rate = 75
  RETURNING d.row_id
)
DELETE FROM daily_operator_rate_backup b USING put WHERE b.row_id = put.row_id;

-- New statements go ABOVE this point. The Mathis library statements below
-- stay the last in this file, with its trash statements the last two
-- (scripts/test-mathis-library.js and scripts/test-mathis-library-trash.js
-- check both).

-- ─────────────────────────────────────────────────
-- MATHIS LIBRARY — outside documents Mathis can search and read
-- (api/lib/mathis-library.js, api/ai/mathis-library.js)
-- ─────────────────────────────────────────────────
-- Specifications, contracts, manuals, spreadsheets and scans people upload
-- for the assistant. The original is kept here, in parts, beside the text
-- read out of it, so the library needs no bucket and every copy of a file
-- lives under the same company scoping as the rest of the database.
--
-- There is no row-level security. Every statement in the code carries
-- company_code = the caller's company, on all three tables, and who may read
-- a document is decided by one rule written twice in mathis-library.js (in
-- JavaScript, and as the SQL filter for lists and searches), tested to agree:
--   private   only its owner, in the same company. Not even a platform admin.
--   division  anyone whose level in that division is at least min_level.
--   company   any login that is not field-only whose best level in any of
--             their divisions is at least min_level.
-- Levels are Mathis's three tiers: 'sales', 'basic' (level 1 and 2) and
-- 'full' (level 3, division admin, platform admin).
--
-- owner_id carries no foreign key on purpose. A document filed to a division
-- or to the company belongs to the people it was filed for, and deleting the
-- account that uploaded it must not delete it for them.
--
-- The CHECKs are named so that widening one later can use this file's
-- drop-then-add pattern. After the first deploy CREATE TABLE IF NOT EXISTS
-- never changes these tables again: a later change must be an ALTER.
CREATE TABLE IF NOT EXISTS mathis_library_docs (
  id            BIGSERIAL   PRIMARY KEY,
  company_code  TEXT        NOT NULL REFERENCES companies(code) ON DELETE CASCADE,
  owner_id      INTEGER     NOT NULL,
  owner_name    TEXT,
  visibility    TEXT        NOT NULL,
  division      TEXT,
  min_level     TEXT        NOT NULL DEFAULT 'basic',
  title         TEXT        NOT NULL,
  filename      TEXT        NOT NULL,
  content_type  TEXT,
  kind          TEXT,
  size_bytes    BIGINT      NOT NULL,
  sha256        TEXT,
  part_count    INTEGER     NOT NULL,
  status        TEXT        NOT NULL DEFAULT 'uploading',
  pages         INTEGER,
  text_chars    INTEGER     NOT NULL DEFAULT 0,
  ocr           BOOLEAN     NOT NULL DEFAULT FALSE,
  note          TEXT,
  error         TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT mathis_library_docs_visibility_chk CHECK (visibility IN ('private', 'division', 'company')),
  CONSTRAINT mathis_library_docs_division_chk CHECK ((visibility = 'division') = (division IS NOT NULL)),
  CONSTRAINT mathis_library_docs_min_level_chk CHECK (min_level IN ('sales', 'basic', 'full')),
  CONSTRAINT mathis_library_docs_status_chk CHECK (status IN ('uploading', 'processing', 'ready', 'no_text', 'failed'))
);

-- The library list (a company's documents, newest first) and the owner's own
-- unfinished uploads, which every new upload sweeps when a day old.
CREATE INDEX IF NOT EXISTS idx_mathis_library_docs_list
  ON mathis_library_docs (company_code, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_mathis_library_docs_owner
  ON mathis_library_docs (company_code, owner_id, status);

-- Why a document did not read, as a word the page can act on (busy,
-- timeout, too_big_to_read, no_text_found, unreadable, damaged, wrong_type).
-- NULL for documents settled before the word was kept.
ALTER TABLE mathis_library_docs ADD COLUMN IF NOT EXISTS error_code TEXT;

-- A start's own random reference, so a start sent again after its answer
-- was lost gets the same upload back instead of a second one.
ALTER TABLE mathis_library_docs ADD COLUMN IF NOT EXISTS upload_ref TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_mathis_library_docs_ref
  ON mathis_library_docs (company_code, owner_id, upload_ref)
  WHERE upload_ref IS NOT NULL;

-- Whether a file is already in the library (folder upload's have action),
-- by its fingerprint.
CREATE INDEX IF NOT EXISTS idx_mathis_library_docs_sha
  ON mathis_library_docs (company_code, sha256);

-- The original file, in parts of 2 MB each (the last one shorter). Written
-- with decode(..., 'base64') and read with encode(bytes, 'base64') a part at
-- a time, so no request or answer passes the platform's 4.5 MB body limit.
-- An original is never served as raw bytes from this site.
CREATE TABLE IF NOT EXISTS mathis_library_parts (
  doc_id        BIGINT      NOT NULL REFERENCES mathis_library_docs(id) ON DELETE CASCADE,
  company_code  TEXT        NOT NULL,
  part_no       INTEGER     NOT NULL,
  bytes         BYTEA       NOT NULL,
  PRIMARY KEY (doc_id, part_no)
);

-- The text read out of a document, about 1,800 characters a chunk, never
-- across a page. page is the page, slide or sheet number, NULL when the file
-- has none. tsv is generated by Postgres: an INSERT never names it.
CREATE TABLE IF NOT EXISTS mathis_library_chunks (
  doc_id        BIGINT      NOT NULL REFERENCES mathis_library_docs(id) ON DELETE CASCADE,
  company_code  TEXT        NOT NULL,
  chunk_no      INTEGER     NOT NULL,
  page          INTEGER,
  body          TEXT        NOT NULL,
  tsv           tsvector    GENERATED ALWAYS AS (to_tsvector('english', body)) STORED,
  PRIMARY KEY (doc_id, chunk_no)
);
CREATE INDEX IF NOT EXISTS idx_mathis_library_chunks_tsv
  ON mathis_library_chunks USING GIN (tsv);
CREATE INDEX IF NOT EXISTS idx_mathis_library_chunks_company
  ON mathis_library_chunks (company_code);

-- ─────────────────────────────────────────────────
-- MATHIS PLAN SETS — drawing sheets uploaded together as one library document
-- (api/lib/mathis-plans.js, api/ai/mathis-library.js)
-- ─────────────────────────────────────────────────
-- A plan set is a mathis_library_docs row of kind 'plans' (content type
-- application/x-plan-set) with no parts of its own: its sheets are kept one
-- by one, each in parts of 2 MB, below. Splitting an upload into one set per
-- project only re-points mathis_plan_sheets.doc_id, so a sheet's id never
-- changes. Who may read a set is the library's rule on its document row;
-- every row here carries company_code, and every statement in the code says
-- company_code = the caller's company, as for the library's own tables.
--
-- Every key cascades from mathis_library_docs(id): deleting a set, or the
-- 24-hour sweep of unfinished uploads, takes its sheets and their bytes with
-- it in the same statement.
--
-- Columns for the sheet reader that comes later (attempts, claim_token,
-- record, tokens, cost) are created now so it needs no ALTER. There are no
-- CHECKs: stage, status and mode are values the code owns and will grow.
--
-- Additive only, so a deploy can apply it to the live database as often as
-- it likes: CREATE ... IF NOT EXISTS and ADD COLUMN IF NOT EXISTS.
CREATE TABLE IF NOT EXISTS mathis_plan_sets (
  doc_id            BIGINT      PRIMARY KEY REFERENCES mathis_library_docs(id) ON DELETE CASCADE,
  company_code      TEXT        NOT NULL,
  stage             TEXT        NOT NULL DEFAULT 'uploading',
  sheet_count       INTEGER     NOT NULL DEFAULT 0,
  total_bytes       BIGINT      NOT NULL DEFAULT 0,
  upload_key        TEXT,
  title_given       BOOLEAN     NOT NULL DEFAULT FALSE,
  split_from        BIGINT,
  split_index       INTEGER,
  split_filing      JSONB,
  job_division      TEXT,
  job_id            TEXT,
  replaces_doc_id   BIGINT,
  read_mode         TEXT        NOT NULL DEFAULT 'direct',
  estimate_cents    INTEGER,
  cap_cents         INTEGER,
  reserved_cents    INTEGER     NOT NULL DEFAULT 0,
  spent_cents       INTEGER     NOT NULL DEFAULT 0,
  started_by        INTEGER,
  started_at        TIMESTAMPTZ,
  paused_reason     TEXT,
  finish_token      TEXT,
  finish_claimed_at TIMESTAMPTZ,
  finish_result     JSONB,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- The sets split from one upload, found together to show and to merge back;
-- and an owner's unfinished set with the same sheets, to resume an upload.
CREATE INDEX IF NOT EXISTS idx_mathis_plan_sets_split
  ON mathis_plan_sets (company_code, split_from);
CREATE INDEX IF NOT EXISTS idx_mathis_plan_sets_upload_key
  ON mathis_plan_sets (company_code, upload_key);

-- One sheet: its file as declared (seq is its place in the upload, 1..n),
-- what the free first pass read from its text layer (contacts already
-- removed), and the reader's columns.
CREATE TABLE IF NOT EXISTS mathis_plan_sheets (
  id              BIGSERIAL   PRIMARY KEY,
  doc_id          BIGINT      NOT NULL REFERENCES mathis_library_docs(id) ON DELETE CASCADE,
  company_code    TEXT        NOT NULL,
  seq             INTEGER     NOT NULL,
  source_name     TEXT,
  size_bytes      BIGINT      NOT NULL,
  sha256          TEXT        NOT NULL,
  part_count      INTEGER     NOT NULL,
  width_pt        REAL,
  height_pt       REAL,
  rotation        INTEGER,
  page_count      INTEGER,
  text_words      INTEGER,
  text_layer      TEXT,
  text_cut        BOOLEAN     NOT NULL DEFAULT FALSE,
  scan            BOOLEAN     NOT NULL DEFAULT FALSE,
  problem         TEXT,
  scrubbed        INTEGER     NOT NULL DEFAULT 0,
  first_pass_ms   INTEGER,
  title_block     JSONB,
  sheet_number    TEXT,
  sheet_title     TEXT,
  project_title   TEXT,
  revision        TEXT,
  revision_date   TEXT,
  status          TEXT        NOT NULL DEFAULT 'uploading',
  attempts        INTEGER     NOT NULL DEFAULT 0,
  next_try_at     TIMESTAMPTZ,
  claimed_at      TIMESTAMPTZ,
  claim_token     TEXT,
  mode            TEXT,
  record          JSONB,
  record_version  INTEGER,
  density         INTEGER,
  tokens_in       INTEGER,
  tokens_out      INTEGER,
  cost_cents      INTEGER,
  error           TEXT,
  read_at         TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (doc_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_mathis_plan_sheets_queue
  ON mathis_plan_sheets (status, next_try_at);
CREATE INDEX IF NOT EXISTS idx_mathis_plan_sheets_sha
  ON mathis_plan_sheets (company_code, sha256);

-- A sheet's file in parts of 2 MB (the last one shorter), written with
-- decode(..., 'base64'), so no request passes the platform's body limit.
CREATE TABLE IF NOT EXISTS mathis_plan_sheet_parts (
  sheet_id      BIGINT      NOT NULL REFERENCES mathis_plan_sheets(id) ON DELETE CASCADE,
  company_code  TEXT        NOT NULL,
  part_no       INTEGER     NOT NULL,
  bytes         BYTEA       NOT NULL,
  PRIMARY KEY (sheet_id, part_no)
);

-- Merging split sets back: the merged set's chunks, written here in batches
-- before the one statement that swaps them in, so no request to the database
-- carries every chunk of a big set. Rows live only while a merge runs; any a
-- request that died left behind are cleared by the next merge of that set,
-- or go with the document.
CREATE TABLE IF NOT EXISTS mathis_plan_merge_chunks (
  doc_id        BIGINT      NOT NULL REFERENCES mathis_library_docs(id) ON DELETE CASCADE,
  company_code  TEXT        NOT NULL,
  merge_token   TEXT        NOT NULL,
  chunk_no      INTEGER     NOT NULL,
  page          INTEGER,
  body          TEXT        NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (doc_id, merge_token, chunk_no)
);

-- The plan reader (api/lib/plan-queue.js, api/cron/plan-reader.js): every
-- sheet read as pictures by the model, a queue of sheets worked by the cron.
--
-- A sheet's reading state, beside the columns made in the first step:
--   step            'read' (the sheet itself) or 'zoom' (a small second read
--                   of the spots the first one was unsure of), queued alone
--   verbatim        read word for word (a person asked, re-reading it)
--   zoomed          its zoom read is done, so it is never asked for twice
--   record_cut      what was read ran past the per-sheet text cap
--   reserved_cents  money held for the call in flight, and the New York day
--   reserve_day     it was held on (settled to what the call really cost)
--   reserved_day_cents  what the company's day row holds for that call (the
--                   most it could cost, while the day has room for that)
--   handbacks       times the clock sent it back unread (no attempt used)
-- A set's chunk_layout: 1 is the first step's numbering (1..n across every
-- sheet), 2 the reader's (the index at 1..999, sheet seq k at k*1000 on), so
-- one sheet's chunks can be replaced alone. paused_day is the New York day a
-- daily-limit pause was made on (it lifts the next day).
ALTER TABLE mathis_plan_sheets
  ADD COLUMN IF NOT EXISTS step           TEXT        NOT NULL DEFAULT 'read',
  ADD COLUMN IF NOT EXISTS verbatim       BOOLEAN     NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS zoomed         BOOLEAN     NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS record_cut     BOOLEAN     NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS reserved_cents INTEGER     NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS reserve_day    DATE,
  ADD COLUMN IF NOT EXISTS handbacks      INTEGER     NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS reserved_day_cents INTEGER NOT NULL DEFAULT 0;
ALTER TABLE mathis_plan_sets
  ADD COLUMN IF NOT EXISTS chunk_layout   INTEGER     NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS paused_day     DATE;

-- A sheet's preview picture (a JPEG about 1,200 px wide) for the sheet list.
-- Made when the sheet is drawn for reading, and goes with its sheet.
CREATE TABLE IF NOT EXISTS mathis_plan_previews (
  sheet_id      BIGINT      PRIMARY KEY REFERENCES mathis_plan_sheets(id) ON DELETE CASCADE,
  company_code  TEXT        NOT NULL,
  bytes         BYTEA       NOT NULL,
  width         INTEGER,
  height        INTEGER,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- What a company's plan reading has used on one New York day, in cents:
-- money held for calls in flight plus what finished calls really cost. A
-- call is held here only while the day stays within the company's daily cap
-- (one statement). Never shown on any page.
CREATE TABLE IF NOT EXISTS mathis_plan_spend (
  company_code  TEXT        NOT NULL REFERENCES companies(code) ON DELETE CASCADE,
  day           DATE        NOT NULL,
  cents         INTEGER     NOT NULL DEFAULT 0,
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (company_code, day)
);

-- Whether a company's sheets may be read at all (off unless a platform admin
-- turns it on, and only while PLAN_READER_ENABLED is set too), and its daily
-- cap in cents.
CREATE TABLE IF NOT EXISTS mathis_plan_reader (
  company_code    TEXT        PRIMARY KEY REFERENCES companies(code) ON DELETE CASCADE,
  enabled         BOOLEAN     NOT NULL DEFAULT FALSE,
  daily_cap_cents INTEGER     NOT NULL DEFAULT 10000,
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_by      INTEGER
);

-- MATHIS FILES WHAT IT IS GIVEN (PR 1F): made_from_tier. For a file Mathis
-- made, the tier of the figures it was made from ('sales', 'basic' or 'full',
-- checked in code). NULL means a person uploaded it. Mathis files a library
-- document into Documents or onto a purchase order only when this is NULL or
-- 'sales', because every login that holds the division reads those places,
-- sales included. Kept before the folders section, which stays last.
ALTER TABLE mathis_library_docs
  ADD COLUMN IF NOT EXISTS made_from_tier TEXT;

-- MATHIS SAVES A FILE IT MADE (docs8 D): made_keys. For a file Mathis made
-- and its maker saved, the records it was made from, as the turn's keys were
-- recorded ([{ key, detail }], api/lib/doc-make.js). Whoever opens, lists or
-- re-files it must meet every key now (api/lib/mathis-made-audience.js). NULL
-- for every upload. Kept before the folders section, which stays last.
ALTER TABLE mathis_library_docs
  ADD COLUMN IF NOT EXISTS made_keys JSONB;

-- PLAN REVIEW (step 3): a plan set's review report, written by the plan
-- reader's cron (api/lib/plan-queue.js, api/lib/plan-review.js) from what was
-- read off each sheet, and kept with its set (the row cascades with the
-- document). One row per set and kind: 'review' now (later kinds name the
-- set they compare against in against_doc_id). status is waiting, writing,
-- ready or failed (checked in code, no CHECK: the values may grow).
-- wait_reason says why a waiting row waits ('set_limit' or 'day_limit'), and
-- waited_cap the set's cap when it stopped at the set limit (it waits until
-- the cap changes). sections and body are the report, groups each sheet
-- group's answer so far (a review cut off by the run's clock carries on
-- without paying again), covered what each sheet was when the review was
-- written and covered_hash its hash: a review whose hash differs from its
-- sheets' now is out of date (worked out when read, never stored).
-- tokens_in, tokens_out, cost_cents and the reservation columns are for the
-- server's own limits and records: no page, answer or tool ever reads them.
CREATE TABLE IF NOT EXISTS mathis_plan_reviews (
  id                 BIGSERIAL   PRIMARY KEY,
  doc_id             BIGINT      NOT NULL REFERENCES mathis_library_docs(id) ON DELETE CASCADE,
  company_code       TEXT        NOT NULL,
  kind               TEXT        NOT NULL DEFAULT 'review',
  against_doc_id     BIGINT,
  version            INTEGER,
  status             TEXT        NOT NULL DEFAULT 'waiting',
  wait_reason        TEXT,
  waited_cap         INTEGER,
  sections           JSONB,
  body               TEXT,
  groups             JSONB,
  covered            JSONB,
  covered_hash       TEXT,
  tokens_in          INTEGER,
  tokens_out         INTEGER,
  cost_cents         INTEGER,
  claim_token        TEXT,
  claimed_at         TIMESTAMPTZ,
  attempts           INTEGER     NOT NULL DEFAULT 0,
  next_try_at        TIMESTAMPTZ,
  reserved_cents     INTEGER     NOT NULL DEFAULT 0,
  reserved_day_cents INTEGER     NOT NULL DEFAULT 0,
  reserve_day        DATE,
  error              TEXT,
  armed_by           INTEGER,
  armed_at           TIMESTAMPTZ,
  written_at         TIMESTAMPTZ,
  created_by         INTEGER,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_mathis_plan_reviews_one
  ON mathis_plan_reviews (doc_id, kind, coalesce(against_doc_id, 0));
CREATE INDEX IF NOT EXISTS idx_mathis_plan_reviews_queue
  ON mathis_plan_reviews (status, next_try_at);

-- PLAN REVIEW (step 4): a set linked to a job (mathis_plan_sets.job_division
-- and job_id), its items matched to that job's bid lines, and two revisions
-- of a set compared. The reader's cron writes a 'match' row (one per set, for
-- the job it names here) and a 'diff' row (the newer set, against_doc_id the
-- older) in mathis_plan_reviews, under the review's own claim and limits.
ALTER TABLE mathis_plan_reviews
  ADD COLUMN IF NOT EXISTS job_division TEXT,
  ADD COLUMN IF NOT EXISTS job_id       TEXT;

-- One plan item (a quantity or a specification read off sheet seq sheet_id,
-- item_key the hash of its kind, words and place) matched to one bid line
-- of the linked job: bid_item_id the bid item's own id, cost_code and
-- sub_code its codes (shown, and the key where a bid item has no id), or
-- none of them for "not in the bid". how is 'model' (the reader's match,
-- replaced when it matches again) or 'person' (a level 3's correction, which
-- a new match never overwrites). One row per set, job, sheet and item: a
-- correction sent twice lands once. item_text is the item's words as read
-- (contacts and prices out), shown when a correction's item is no longer on
-- its sheet. Quantities and money are never stored here: the bid's figures
-- are read live. The rows go with the set.
CREATE TABLE IF NOT EXISTS mathis_plan_matches (
  id            BIGSERIAL   PRIMARY KEY,
  doc_id        BIGINT      NOT NULL REFERENCES mathis_library_docs(id) ON DELETE CASCADE,
  company_code  TEXT        NOT NULL,
  job_division  TEXT        NOT NULL,
  job_id        TEXT        NOT NULL,
  sheet_id      INTEGER     NOT NULL,
  item_key      TEXT        NOT NULL,
  item_text     TEXT,
  bid_item_id   TEXT,
  cost_code     TEXT,
  sub_code      TEXT,
  how           TEXT        NOT NULL,
  confidence    TEXT,
  reason        TEXT,
  created_by    INTEGER,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_mathis_plan_matches_one
  ON mathis_plan_matches (doc_id, job_division, job_id, sheet_id, item_key);

-- ─────────────────────────────────────────────────
-- MATHIS LIBRARY FOLDERS — a folder tree over the library's documents
-- (api/lib/mathis-library.js, api/ai/mathis-library.js)
-- ─────────────────────────────────────────────────
-- A folder is filed exactly as a document is (private, a division at a level,
-- or the whole company at a level), and its filing FOLLOWS INTO EVERYTHING IN
-- IT: a folder is readable when its own filing is AND its parent is, all the
-- way up, and a document in a folder is readable when its own filing is AND
-- its folder is. So nothing inside a folder is ever more open than the
-- folder, and narrowing a folder narrows everything under it at once. That
-- rule is computed per request in mathis-library.js and handed to the same
-- SQL read filter as before (folder_id NULL, or one of the readable folders).
--
-- The links (parent_id, and folder_id below) have no ON DELETE action on
-- purpose. SET NULL would move a folder's contents to the top of the library
-- when it went, widening every one of them back to its own filing. A folder
-- is deleted only when it holds nothing at all, checked in the code, and the
-- default NO ACTION refuses the rest. A company deleted takes both tables
-- with it in one statement (both cascade from companies, and NO ACTION is
-- checked only at the end of that statement).
--
-- owner_id carries no foreign key, as on mathis_library_docs: a folder filed
-- for a division belongs to the people it was filed for.
--
-- Additive only, so a deploy can apply it to the live database as often as
-- it likes: CREATE ... IF NOT EXISTS and ADD COLUMN IF NOT EXISTS. The CHECKs
-- mirror the documents' and are named for the same drop-then-add pattern.
CREATE TABLE IF NOT EXISTS mathis_library_folders (
  id            BIGSERIAL   PRIMARY KEY,
  company_code  TEXT        NOT NULL REFERENCES companies(code) ON DELETE CASCADE,
  parent_id     BIGINT      REFERENCES mathis_library_folders(id),
  owner_id      INTEGER     NOT NULL,
  owner_name    TEXT,
  name          TEXT        NOT NULL,
  visibility    TEXT        NOT NULL,
  division      TEXT,
  min_level     TEXT        NOT NULL DEFAULT 'basic',
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT mathis_library_folders_visibility_chk CHECK (visibility IN ('private', 'division', 'company')),
  CONSTRAINT mathis_library_folders_division_chk CHECK ((visibility = 'division') = (division IS NOT NULL)),
  CONSTRAINT mathis_library_folders_min_level_chk CHECK (min_level IN ('sales', 'basic', 'full'))
);

-- A company's folders (read whole on every library request) and one
-- folder's subfolders (the empty check before a delete).
CREATE INDEX IF NOT EXISTS idx_mathis_library_folders_parent
  ON mathis_library_folders (company_code, parent_id);

-- The folder a document sits in. NULL is the top of the library.
ALTER TABLE mathis_library_docs
  ADD COLUMN IF NOT EXISTS folder_id BIGINT REFERENCES mathis_library_folders(id);

-- One folder's documents (the empty check before a delete).
CREATE INDEX IF NOT EXISTS idx_mathis_library_docs_folder
  ON mathis_library_docs (company_code, folder_id);

-- A folder upload's own random reference for each folder it makes, so a
-- create sent again after its answer was lost (by the page, or by the
-- browser itself on a dropped connection) gets the same folder back
-- instead of a second one of the same name. NULL for every other folder.
ALTER TABLE mathis_library_folders ADD COLUMN IF NOT EXISTS create_ref TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_mathis_library_folders_ref
  ON mathis_library_folders (company_code, owner_id, create_ref)
  WHERE create_ref IS NOT NULL;

-- ─────────────────────────────────────────────────
-- MATHIS LIBRARY TAGS — people told about a library file
-- (api/lib/mathis-tags.js, api/lib/mathis-actions/kinds/tags.js)
-- ─────────────────────────────────────────────────
-- A tag is a pointer, never a grant: it puts a file on someone's "Shared
-- with me" list and nothing else. Every read still runs the library's own
-- rule for that person, so a tag on a file they cannot open shows them
-- nothing. A tag is removed by setting removed_at (a tombstone, so Undo can
-- put it back). A file deleted for good or a login deleted takes its tags
-- with it. seen_at is set when the person opens, downloads or reads it.
CREATE TABLE IF NOT EXISTS mathis_library_tags (
    id             BIGSERIAL    PRIMARY KEY,
    company_code   TEXT         NOT NULL REFERENCES companies(code) ON DELETE CASCADE,
    doc_id         BIGINT       NOT NULL REFERENCES mathis_library_docs(id) ON DELETE CASCADE,
    user_id        INTEGER      NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    tagged_by      INTEGER,
    tagged_by_name TEXT,
    note           TEXT,
    created_at     TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
    seen_at        TIMESTAMPTZ,
    removed_at     TIMESTAMPTZ,
    removed_by     INTEGER
);

-- One live tag per person per file.
CREATE UNIQUE INDEX IF NOT EXISTS idx_mathis_library_tags_live
  ON mathis_library_tags (doc_id, user_id)
  WHERE removed_at IS NULL;

-- A person's Shared with me list and its count.
CREATE INDEX IF NOT EXISTS idx_mathis_library_tags_person
  ON mathis_library_tags (company_code, user_id)
  WHERE removed_at IS NULL;

-- ─────────────────────────────────────────────────
-- MATHIS LIBRARY TRASH — a deleted file is kept 30 days, then purged
-- (api/lib/mathis-library.js deleteDoc, restoreDoc, trashList, purgeTrash,
-- api/cron/mathis-actions-sweep.js)
-- ─────────────────────────────────────────────────
-- Delete moves a finished library file to the trash: deleted_at is set and
-- every reader in the library code leaves the row out. An admin who manages
-- it (or, for a private file, its owner) can put it back for 30 days, then
-- the sweep deletes it for good, with its parts and text (they cascade).
-- Plan sets and unfinished uploads are still deleted at once.
--
-- While a file is in the trash its live filing is private to its uploader
-- (visibility private, no division), so a build still running the library
-- code from before the trash shows it to nobody else. Its real filing is
-- kept beside it:
--   trashed_own_*      the file's own filing when it was trashed, which a
--                      put back into its folder restores
--   trashed_* and trashed_owner_id
--                      the narrowest of its own filing and every folder
--                      above it then, which decides who may put it back and
--                      the filing it gets at the top if its folder changed
--                      or went
-- deleted_by and deleted_by_name say who moved it there.
--
-- The CHECK rides on deleted_at's own ADD COLUMN, so it is added exactly
-- once with the column: a plan set ('plans') is never in the trash, so the
-- plan modules' reads and writes, which reach plan rows only, need no
-- trash check. Additive only: ADD COLUMN IF NOT EXISTS and CREATE INDEX IF
-- NOT EXISTS, safe to apply as often as a deploy likes.
ALTER TABLE mathis_library_docs
  ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ
    CONSTRAINT mathis_library_docs_trash_kind_chk CHECK (deleted_at IS NULL OR kind IS DISTINCT FROM 'plans'),
  ADD COLUMN IF NOT EXISTS deleted_by INTEGER,
  ADD COLUMN IF NOT EXISTS deleted_by_name TEXT,
  ADD COLUMN IF NOT EXISTS trashed_own_visibility TEXT,
  ADD COLUMN IF NOT EXISTS trashed_own_division TEXT,
  ADD COLUMN IF NOT EXISTS trashed_own_min_level TEXT,
  ADD COLUMN IF NOT EXISTS trashed_visibility TEXT,
  ADD COLUMN IF NOT EXISTS trashed_division TEXT,
  ADD COLUMN IF NOT EXISTS trashed_min_level TEXT,
  ADD COLUMN IF NOT EXISTS trashed_owner_id INTEGER;

-- A company's trash (the trash list) and the sweep's oldest-first purge.
CREATE INDEX IF NOT EXISTS idx_mathis_library_docs_trash
  ON mathis_library_docs (company_code, deleted_at)
  WHERE deleted_at IS NOT NULL;
