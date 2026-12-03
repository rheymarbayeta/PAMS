# Applications Module — Workflow & Data Model

PAMS (Permit Application Management System) tracks permit applications from entity selection through assessment, approval, payment, issuance, and release. This document describes the **Next.js routes under** `frontend/app/applications`, the **REST API** (`backend/routes/applications.js`), and the **MySQL tables** involved.

---

## Access & navigation

| Item | Detail |
|------|--------|
| Nav label | **Applications** (`/applications`) |
| Permission | `applications` (see `frontend/config/moduleRegistry.ts`) |
| API base | `GET/POST/PUT/DELETE` → `/api/applications` (via `frontend/services/api`) |

Users without broad list access are scoped by role (Assessor sees `Pending`; Approver sees `Pending Approval`; others may see only their own creations). SuperAdmin, Admin, Viewer, and Application Creator see the full pool (`applicationsService.buildListFilters`).

---

## Frontend route map

| Route | Purpose |
|-------|---------|
| `/applications` | Paginated list (list / grid / table views), filters, delete (role-gated) |
| `/applications/create` | 5-step wizard: Entity → Permit rule → Location → Parameters → Review |
| `/applications/new` | Legacy redirect → `/applications/create` |
| `/applications/[id]` | Detail hub: parameters, fees, audit, attachments, status actions, reports |
| `/applications/[id]/assess` | Manual fee assessment (add/remove fees, submit for approval) |
| `/applications/[id]/approve` | Approve / reject; optional fee amount edits before approve |
| `/applications/[id]/payment` | Record official receipt(s); pre-fills total from assessment record |
| `/applications/[id]/print` | Triggers PDF download via `GET /api/applications/:id/print` |
| `/applications/[id]/assess` | Used when quantity-based auto-assess is not used from detail page |

**Query params on list:** `?filter=<status>` and `?permitCategory=<permit type name>` initialize status and permit-type filters.

---

## Lifecycle & status machine

Canonical transitions are enforced in `backend/utils/stateMachines.js`:

```text
Pending          → Pending Approval | Assessed | Rejected
Assessed           → Pending Approval | Pending
Pending Approval → Approved | Rejected | Assessed
Approved         → Paid | Assessed   (re-assess)
Paid             → Issued
Issued           → Released
Released         → (terminal)
Rejected         → (terminal)
```

### Typical happy path

```mermaid
stateDiagram-v2
    [*] --> Pending: POST /api/applications
    Pending --> PendingApproval: PUT /assess (fees + assessment record)
    PendingApproval --> Approved: PUT /approve
    note right of PendingApproval: Multi-step approval chain may delay final Approved
    Approved --> Paid: POST /payment when sum(payments) >= total_amount_due
    Paid --> Issued: PUT /issue (assigns permit_number, validity)
    Issued --> Released: PUT /release (released_by, received_by)
    Released --> [*]
```

**Notes:**

- **`PUT /assess`** moves status **`Pending` (or `Assessed`) → `Pending Approval`**, writes `assessment_records` + `assessment_record_fees`, sets `assessor_id`, and may call `startApprovalChain()` (`application_approval_steps`).
- **`Assessed`** is mainly a **working / rollback state** (e.g. `PUT /reassess` from `Approved` → `Assessed`). Fee add/remove is allowed while status is `Pending` or `Assessed`.
- **Quantity / percent rules:** From detail, assessors may run one-shot `PUT /assess` with `quantity_entered` when `assessment_rule_quantity_fees` is enabled; otherwise they open `/assess`.
- **Payment:** Status becomes **`Paid`** only when cumulative payments ≥ `assessment_records.total_amount_due` (`applicationsService.recordPayment`).
- **Issue:** Only from **`Paid`**; sets `permit_number`, `issued_by_user_id`, `issued_at`, and may adjust `validity_date` from permit type or parameters.
- **Renewal:** `POST /api/applications/:id/renew` clones a new `Pending` application with `application_type = 'RENEWAL'`, `parent_application_id`, and `renewal_count`.

---

## Role matrix (primary actions)

| Action | Roles (typical) | UI location | API |
|--------|-----------------|-------------|-----|
| Create application | SuperAdmin, Admin, Application Creator | List → New; wizard | `POST /` |
| Edit parameters | SuperAdmin, Admin, Application Creator, Assessor, Approver | Detail | `PUT /:id` |
| Assess / submit | SuperAdmin, Admin, Assessor | Detail or `/assess` | `POST /:id/fees`, `PUT /:id/assess` |
| Approve / reject | SuperAdmin, Admin, Approver | Detail or `/approve` | `PUT /:id/approve`, `PUT /:id/reject` |
| Adjust fee at approval | SuperAdmin, Admin, Approver | `/approve` | `PUT /:id/fees/:feeId` |
| Record payment | SuperAdmin, Admin, Application Creator | `/payment` | `POST /:id/payment` |
| Issue permit | SuperAdmin, Admin, Approver | Detail (status = Paid) | `PUT /:id/issue` |
| Release permit | SuperAdmin, Admin, Approver | Detail (status = Issued) | `PUT /:id/release` |
| Re-assess after approve | SuperAdmin, Admin, Approver | Detail | `PUT /:id/reassess` |
| Renew | SuperAdmin, Admin, Application Creator | Detail (Issued/Released) | `POST /:id/renew` |
| Delete | SuperAdmin (any status); Admin/Creator (**Pending only**) | List / Detail | `DELETE /:id` |
| Print PDF | Paid / Issued / Released | Detail, `/print` | `GET /:id/print` |

Reports on the detail page use static HTML templates under `frontend/public/` (e.g. `permit-report.html`, `assessment-report.html`, attribute-specific templates) with optional saved overrides in `report_customizations`.

---

## Step-by-step workflows

### 1. Create (`/applications/create`)

1. **Entity** — Select existing entity or inline-create via entities API; optional `?entity_id=` preset.
2. **Permit** — Choose active **assessment rule** (`rule_id`); label stored as `permit_type` (`PermitTypeName - AttributeName`).
3. **Location** — Municipality, barangay, street, province, country (defaults from system settings).
4. **Parameters** — Attribute-driven fields (`ParameterFields`, `applicationParameters.ts`).
5. **Review & submit** — `POST /api/applications` with bundled location parameters + user parameters.

**Backend effects:**

- Generates `application_id` and human-readable `application_number` via `application_sequence`.
- Inserts row in `applications` (`status = 'Pending'`, `creator_id`, `rule_id`, `permit_type_id`, optional `validity_date` from `Valid Until` parameter).
- Inserts rows in `application_parameters`.
- Audit: `CREATE_APP`; notification to Assessor role.

### 2. Assessment

**Path A — Manual (`/applications/[id]/assess`):**

1. Optionally auto-populate fees from `assessment_rule_fees` when `rule_id` is set.
2. Add/remove line items → `assessed_fees` (`POST/DELETE /:id/fees`).
3. **Submit for approval** → `PUT /:id/assess` builds formal `assessment_records` snapshot.

**Path B — Quantity / percent (detail page):**

1. Load rule config from `GET /api/quantity-fees/assessment-rules/:ruleId/quantity-fee`.
2. Single `PUT /:id/assess` with `quantity_entered` (or day count from parameters).

### 3. Approval (`/applications/[id]/approve` or detail)

1. Requires `Pending Approval`.
2. If approval chain exists, each `PUT /approve` may complete one `application_approval_steps` row until chain is done.
3. Final approve → `Approved`; updates `assessment_records.approved_by_user_id`.
4. Reject → `Rejected` with optional reason (audit logged).

### 4. Payment (`/applications/[id]/payment`)

1. Allowed when status is `Approved` or partial `Paid`.
2. Loads `GET /:id/assessment-record` for `total_amount_due`.
3. `POST /:id/payment` inserts `payments` and dual-writes `payment_ledger`.
4. When paid in full → status `Paid`.

### 5. Issue & release (detail)

1. **Issue** (`Paid` → `Issued`): assigns `permit_number`, validity rules from `permit_types` / parameters.
2. **Release** (`Issued` → `Released`): captures `released_by`, `received_by`, `released_at`.

### 6. Delete

Transactional cascade (see API): `assessment_record_fees`, `assessment_records`, `assessed_fees`, `application_parameters`, `payments`; `audit_trail.application_id` nulled; then `applications` row removed.

---

## Database tables

### Core application tables

#### `applications`

Central permit case record.

| Column (representative) | Description |
|-------------------------|-------------|
| `application_id` | PK (hash string) |
| `application_number` | Unique display number (YYYY-MM-### style) |
| `permit_number` | Assigned at issue (renewals may inherit parent) |
| `entity_id` | FK → `entities` |
| `creator_id`, `assessor_id`, `approver_id` | FK → `users` |
| `issued_by_user_id`, `issued_at` | Issue audit |
| `released_by`, `received_by`, `released_at` | Release handshake |
| `permit_type`, `permit_type_id` | Denormalized label + FK |
| `rule_id` | FK → `assessment_rules` (fee/attribute binding) |
| `status` | Workflow enum (includes `Rejected` in production schema) |
| `validity_date` | Permit expiry / custom validity |
| `application_type`, `parent_application_id`, `renewal_count` | Renewal chain |
| `org_unit_id` | Optional org scoping (Phase 3) |
| `created_at`, `updated_at` | Timestamps |

#### `application_parameters`

EAV metadata per application (`param_name`, `param_value`). Location wizard fields and permit-specific attributes live here.

#### `application_sequence`

Monthly counter for `application_number` generation (`period`, `sequence_number`).

#### `assessed_fees`

Working fee lines during assessment (before/while preparing formal assessment record).

| Column | Description |
|--------|-------------|
| `assessed_fee_id` | PK |
| `application_id` | FK |
| `fee_id` | FK → `fees_charges` |
| `assessed_amount`, `unit_amount`, `quantity` | Amounts |
| `assessed_by_user_id` | FK → `users` |

#### `assessment_records`

One summary row per application (created on assess submit); unique on `application_id`.

Includes business snapshot fields, `total_amount_due`, quarterly splits, `prepared_by_user_id`, `approved_by_user_id`.

#### `assessment_record_fees`

Frozen fee lines tied to `assessment_id` (surcharge/interest/total per line).

#### `payments`

| Column | Description |
|--------|-------------|
| `payment_id` | PK |
| `application_id` | FK |
| `official_receipt_no` | Unique per application |
| `payment_date`, `amount`, `address` | Receipt data |
| `recorded_by_user_id` | FK → `users` |

#### `payment_ledger`

Cross-module ledger entry mirrored from permit payments (`module = 'permits'`, `reference_type = 'application'`).

#### `audit_trail`

`application_id`, `action`, `details`, `user_id`, `timestamp`. Returned on detail GET; some deletes preserve rows with null FK.

#### `report_customizations`

Optional JSON overrides for assessment / permit / endorsement HTML reports per `application_id`.

#### `attachments`

Generic files (`module`, `reference_type`, `reference_id`); detail page uses `AttachmentsPanel` → `/api/attachments`.

#### `application_approval_steps`

Per-step approval chain state when enterprise approval chains are configured (`approval_chains`, `approval_chain_steps`).

#### `notifications`

User alerts (e.g. new app for assessor, approved for creator).

---

### Reference & configuration tables (read during workflow)

| Table | Role in applications flow |
|-------|---------------------------|
| `entities` | Applicant / business |
| `users` | Creators, assessors, approvers, cashiers |
| `permit_types` | Validity type/date, naming |
| `attributes` | Permit attribute (e.g. DISCO, cockfight) via `assessment_rules.attribute_id` |
| `assessment_rules` | Links permit type + attribute; drives default fees |
| `assessment_rule_fees` | Default fee schedule for a rule |
| `assessment_rule_quantity_fees` | Quantity or percent-based auto assess |
| `fees_categories`, `fees_charges` | Master fee catalog |
| `approval_chains`, `approval_chain_steps` | Multi-step approval definition |
| `system_settings` | Defaults (municipality, template attribute lists, signatories) |

---

### Entity-relationship (simplified)

```mermaid
erDiagram
    entities ||--o{ applications : "entity_id"
    users ||--o{ applications : "creator_id"
    assessment_rules ||--o{ applications : "rule_id"
    permit_types ||--o{ applications : "permit_type_id"
    applications ||--o{ application_parameters : "application_id"
    applications ||--o{ assessed_fees : "application_id"
    applications ||--|| assessment_records : "application_id"
    assessment_records ||--o{ assessment_record_fees : "assessment_id"
    applications ||--o{ payments : "application_id"
    applications ||--o{ application_approval_steps : "application_id"
    applications ||--o| report_customizations : "application_id"
    fees_charges ||--o{ assessed_fees : "fee_id"
```

---

## REST API summary

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/applications` | Paginated list (`page`, `limit`, `status`, `permit_type`, `search`) |
| POST | `/api/applications` | Create |
| GET | `/api/applications/:id` | Detail + parameters + assessed_fees + audit_trail |
| PUT | `/api/applications/:id` | Update parameters |
| DELETE | `/api/applications/:id` | Delete (cascade) |
| POST | `/api/applications/:id/fees` | Add assessed fee |
| DELETE | `/api/applications/:id/fees/:feeId` | Remove assessed fee |
| PUT | `/api/applications/:id/fees/:feeId` | Update assessed amount (approval) |
| PUT | `/api/applications/:id/assess` | Submit assessment → Pending Approval |
| PUT | `/api/applications/:id/approve` | Approve (possibly multi-step) |
| PUT | `/api/applications/:id/reject` | Reject |
| PUT | `/api/applications/:id/reassess` | Approved → Assessed |
| GET/POST | `/api/applications/:id/payment` | List / record payments |
| GET | `/api/applications/:id/assessment-record` | Totals for cashier |
| GET | `/api/applications/:id/assessment` | Assessment report JSON/PDF helpers |
| GET | `/api/applications/:id/assessment/html` | HTML assessment report |
| GET | `/api/applications/:id/print` | Permit PDF |
| PUT | `/api/applications/:id/issue` | Issue permit |
| PUT | `/api/applications/:id/release` | Release permit |
| POST | `/api/applications/:id/renew` | Renewal clone |
| GET/PUT/DELETE | `/api/applications/:id/report-customization/:reportType` | Saved report edits |

Related APIs used by the UI: `/api/entities`, `/api/assessment-rules`, `/api/permit-types`, `/api/fees/charges`, `/api/quantity-fees/...`, `/api/settings`, `/api/attachments`.

---

## List view data columns

The list query (`applicationsRepository.listApplications`) exposes:

- `application_id`, `application_number`, `permit_number`
- `entity_name`, derived `permit_type_name`, `attribute_name` (parsed from `permit_type`)
- `status`, `validity_date`, `created_at`
- `creator_name`, `assessor_name`, `approver_name`
- Location snippets from pivoted `application_parameters`

**Expiration badges** (Issued/Released only): Expired / Expiring Soon / Active based on `validity_date`.

---

## Implementation references

| Area | Location |
|------|----------|
| List UI | `frontend/app/applications/page.tsx` |
| Wizard | `frontend/app/applications/create/page.tsx` |
| Detail & actions | `frontend/app/applications/[id]/page.tsx` |
| List response helper | `frontend/utils/applicationsApi.ts` |
| Parameter defaults | `frontend/utils/applicationParameters.ts` |
| API routes | `backend/routes/applications.js` |
| List filters & payments | `backend/modules/permits/applicationsService.js` |
| SQL list/detail | `backend/modules/permits/applicationsRepository.js` |
| Status machine | `backend/utils/stateMachines.js` |
| Approval chains | `backend/utils/approvalEngine.js` |
| Schema baseline | `database/schema.sql`, `database/schema_empty.sql` (+ migrations) |

---

*Generated from the PAMS codebase. Update this file when routes, statuses, or schema migrations change.*