# Segments API

Media.net APM case study: an internal API for creating, searching and validating targeting segments.

- **Live prototype:** https://segments-api-6hsf.onrender.com (sign in as `priya` / `segments-demo`; the free host sleeps when idle, so the first load can take up to a minute)
- **Prototype code and setup:** [The prototype](#8-the-prototype) section below

| # | Section |
| --- | --- |
| 1 | [Summary](#1-summary) |
| 2 | [Problem, users and assumptions](#2-problem-users-and-assumptions) |
| 3 | [Proposed solution](#3-proposed-solution) |
| 4 | [API design, validation and security](#4-api-design-validation-and-security) |
| 5 | [MVP scope and build vs buy](#5-mvp-scope-and-build-vs-buy) |
| 6 | [Success metrics and risks](#6-success-metrics-and-risks) |
| 7 | [Rollout, experiment and dependencies](#7-rollout-experiment-and-dependencies) |
| 8 | [The prototype](#8-the-prototype) |

---

## 1. Summary

**Segments API: search, create and validate segments.** Validation happens at creation time; the ad server makes no calls at bid time.

| Scope | Constraints |
| --- | --- |
| 14 REST endpoints in 3 groups | 0 user IDs stored |
| 5 validation checks per write | 0 calls at bid time |

| Problem | Solution | Rollout |
| --- | --- | --- |
| Segment creation is manual and inconsistent | Central catalog with built-in validation | Phased, team by team |
| 01 Duplicate definitions: same audience in several tools | A. Search: owner, signals, reach range | 0. Shadow mode: ad server reads in parallel |
| 02 Low visibility: owner and logic unclear | B. Self-serve creation: approved signals, AND / OR logic | 1. Pilot: one ops team vs. baseline |
| 03 Manual compliance: ticket-based and slow | C. Validation: 5 checks, pass / warn / block | 2. Team-by-team rollout, then default for all teams |

**North Star:** % of live campaigns using a validated catalog segment.

**Requirements:** a pilot ops team, an ad-serving engineer, and a legal owner for sensitive signals.

**Working prototype walkthrough**

1. Sign in: `priya` / `segments-demo`
2. Search "india", open a segment
3. Create a segment and run checks
4. Publish, attach to a campaign, retire
5. Developer view: sync feed

| Real | Simulated |
| --- | --- |
| Postgres, roles, checks, versions, audit, sync, analytics, 18 tests | Ad server, ad delivery, reach sample, SSO |

---

## 2. Problem, users and assumptions

**Segment creation is manual, slow and hard to audit.** There is no record of whether a segment was compliant before launch.

### Current workflow (assumed; to be validated)

```mermaid
flowchart LR
  A[1 · Search<br/>via chat] --> B[2 · Evaluate<br/>unclear names] --> C[3 · Request<br/>data eng. ticket] --> D[4 · Compliance<br/>manual] --> E[5 · Launch<br/>attach segment ID] --> F[6 · Report<br/>low reach, no cause]
```

### Pain points

| Area | Pain point | Detail |
| --- | --- | --- |
| Discovery: no catalog of existing segments | 01 No search | Depends on individuals |
| | 02 Unclear definitions | Segment logic not visible |
| Creation: each new segment needs a ticket | 03 Data engineering dependency | Queue delays |
| | 04 Duplicate segments | Rebuilt per tool |
| Compliance: checks are manual | 05 Manual review | Inconsistent under time pressure |
| | 06 Unexplained low reach | No diagnostics |

### Target users

| User | Role |
| --- | --- |
| **Campaign ops and account managers** | Primary users |
| Data science | Modelled segments |
| Legal, privacy | Policy owners |
| Ad server | Read-only consumer |

### Key assumptions

- Existing segment store is retained
- Signals are available today
- Consent and purpose are tagged per signal
- Ad server syncs periodically
- Internal callers only
- GDPR / DPDP: no sensitive data, minimum audience size
- Out of scope: external access, ML models, bid-time matching

---

## 3. Proposed solution

**A segments API between internal users and the ad server.** All writes are validated; the ad server reads through a sync feed.

```mermaid
flowchart LR
  subgraph IN[Data in]
    S1[Signal catalog<br/>approved, consent-tagged]
    S2[Segment store<br/>existing]
    S3[IAB taxonomies<br/>content, audience]
    S4[Consent rules<br/>from legal]
    S5[Data platform<br/>not connected: user IDs]:::off
  end
  U[Ops, AMs,<br/>data science] -->|search, create,<br/>publish| API
  S1 & S2 & S3 & S4 --> API[Segments API<br/>REST /v1 · validation on write<br/>sync feed · no user data]
  API -->|pull: /sync?since=| AD[Ad server<br/>cached copy]
  API --> AUD[(Audit log)]
  classDef off stroke-dasharray: 5 5,stroke:#D6283B
```

| Capability | What it does | Addresses |
| --- | --- | --- |
| A. Search | Catalog search by owner, signals, reach range; clone an existing segment | 01, 02 |
| B. Create | Approved signals only; AND / OR logic; labels for users, keys for systems | 03, 04 |
| C. Validate | 5 checks per write. Block: sensitive, purpose, size. Warn: duplicate. Info: consent | 05 |
| D. Publish | Versioning and rollback: draft, live, retired; retirement blocked while in use | 04 |
| E. Sync | Cursor-based ad server feed with cached fallback; not in the bid path | Adoption |
| F. Audit | Append-only change history; match tracing in Phase 2 | 06 |

### Key design decisions

| Decision | Benefit | Cost and mitigation |
| --- | --- | --- |
| Validation at write time | No bid-time latency | Drift: scheduled re-checks |
| Rules only, no user IDs | No personal data stored | Debugging goes through the data platform |
| Pull-based sync | Ad server is never blocked | Staleness: freshness alerts |
| Strict defaults | Compliant by default | Admin override, tracked |

---

## 4. API design, validation and security

**14 REST endpoints in 3 groups; no endpoint returns user data.**

### Validation on every write

```mermaid
flowchart LR
  R[Request<br/>dry-run or publish] --> C1[Sensitive<br/>Block · no override] --> C2[Purpose<br/>Block · no override] --> C3[Min. size<br/>Block · admin override] --> C4[Duplicate<br/>Warn · suggests existing] --> C5[Consent<br/>Info · tag only] --> OK[Saved<br/>with check results]
```

### Endpoints (`/v1`)

| Group | Access | Method | Path |
| --- | --- | --- | --- |
| Read | All roles | GET | `/segments?q=` |
| | | GET | `/segments/{id}` |
| | | GET | `/signals` |
| | | GET | `/analytics` |
| Integration | Ad server | GET | `/sync?since=` |
| | | GET | `/audit` |
| Write | Owning team | POST | `/segments:dry-run` |
| | | POST | `/segments` |
| | | POST | `/segments/{id}:fork` |
| | | PATCH | `/segments/{id}` |
| | | DELETE | `/segments/{id}/draft` |
| | | POST | `/segments/{id}:publish` |
| | | POST | `/segments/{id}:rollback` |
| | | POST | `/segments/{id}:retire` |

Out of scope: bid-time matching, user lists, bulk import.

### Responses from the live prototype

```text
POST /v1/segments:dry-run
{"rules":{"all":[
  {"signal":"in_market_auto","in":["true"]},
  {"signal":"geo_country","in":["IN"]}]}}
→ 200 {"status":"warn","reach":"100K–500K",
  "consent_required":"personalised_ads",
  "checks":[ /* 3 checks: pass */
   {"rule":"near_duplicate","result":"warn",
    "detail":"100% overlap with 'Car shoppers in India' (seg_2041)."},
   {"rule":"consent","result":"info"}]}

GET /v1/users   (as a creator)
→ 403 {"error":{"code":"forbidden",
  "message":"Role \"creator\" cannot do this."}}
```

- **Reach:** shown as a range
- **Errors:** one standard format
- **Modelled segments:** published by data science or admin

### Security

| Control | Control |
| --- | --- |
| SSO and service tokens | Role-based access |
| No user data returned | Consent tag per rule |
| Append-only audit log | Rate limits, input validation |

---

## 5. MVP scope and build vs buy

**Recommendation: build a thin API on the existing segment store.**

### MVP: core workflows and launch requirements

| ID | Feature | Detail |
| --- | --- | --- |
| M1 | Search and detail | Owner, reach range |
| M2 | Create and clone | AND / OR signals |
| M3 | Validation checks | With reason codes |
| M4 | Versions | Draft, live, rollback |
| M5 | Stable IDs | Cursor sync feed |
| M6 | Access | Roles, SSO, audit |

### Phase 2: post-adoption features

| ID | Feature | Detail |
| --- | --- | --- |
| L1 | Explain a match | Trace to signals |
| L2 | Reach forecast | Before launch |
| L3 | Approval flow | High-risk segments |
| L4 | Usage analytics | Flag stale segments |
| L5 | Contextual fallback | When no user ID |
| L6 | Natural-language search | From campaign brief |

### Build vs buy

| Option | For | Against | Decision |
| --- | --- | --- | --- |
| Buy a DMP / CDP | Ready-made | Adds personal data; no contextual signals | Rejected |
| Checks in each tool | No new system | Rules duplicated per tool | Rejected |
| Review checklist | Low cost | Still manual | Rejected |
| **Thin API on existing store** | Single rule set | Ad server integration needed | **Recommended** |

### Alternatives considered (effort and risk: relative estimate)

| Idea | Benefit | Reason rejected | Effort | Risk |
| --- | --- | --- | --- | --- |
| Bid-time checks | Strongest enforcement | Bid-time latency | High | High |
| Exact reach counts | Precision | Re-identification risk | High | High |
| Lookalike models | Better reach | Owned by data science | High | Med |
| Partner access | External revenue | Validate internally first | High | High |
| Push updates | Real-time updates | Pull is more resilient | Med | High |

---

## 6. Success metrics and risks

**Targets are set after the baseline; a guardrail breach pauses rollout.**

**North Star:** % of live campaigns using a validated catalog segment.

| User metrics (leading): adoption | Business metrics (lagging): impact | Guardrails: no regression |
| --- | --- | --- |
| Weekly active creators | Time to launch | Fill, CTR, eCPM vs legacy |
| Week-1 activation | Targeting policy incidents | Sync freshness |
| Segment reuse rate | Duplicate and stale segments | API uptime and error rate |
| Brief-to-live time | Data engineering tickets | Override rate |
| First-attempt pass rate | | |

The prototype computes these on its Analytics page (`GET /v1/analytics`). Each metric is tagged real, simulated or not tracked; ad delivery and revenue are simulated.

### Risk matrix (likelihood vs impact, relative estimate)

| Impact ↓ / Likelihood → | Low | Med | High |
| --- | --- | --- | --- |
| **High** | 6 Signal withdrawn, 7 Retired in use | 2 Integration delay, 3 Sensitive proxies | |
| **Med** | | 4 Size drift | 1 Low adoption, 5 No user ID |
| **Low** | | 8 Owner churn | |

### Mitigation

| # | Risk | Mitigation |
| --- | --- | --- |
| 1 | Low adoption | Migrate top segments first; catalog IDs only |
| 2 | Integration delay | Agree sync format in Phase 0; shadow mode |
| 3 | Sensitive proxies | Legal-owned list; combination checks |
| 4 | Size drift | Scheduled re-check; pause and alert owner |
| 5 | No user ID | Contextual targeting; fallback in Phase 2 |
| 6 | Signal withdrawn | Flag all segments using it |
| 7 | Retired in use | Retirement blocked while in use |
| 8 | Owner churn | Team-level ownership |

---

## 7. Rollout, experiment and dependencies

**Phases are gated by exit criteria, not dates.**

### Phases (size S / M / L: relative estimate)

```mermaid
flowchart LR
  P0[0 · Foundation · L<br/>Exit: parity with legacy] --> P1[1 · Shadow mode · M<br/>Exit: outputs match] --> P2[2 · Pilot · S<br/>Exit: above team baseline] --> P3[3 · Team-by-team · M<br/>Exit: all teams onboarded] --> P4[4 · Default · S<br/>Exit: all segments in catalog]
```

| Phase | Size | Scope | Team | Exit criterion |
| --- | --- | --- | --- | --- |
| 0. Foundation | L | Rules and sync format agreed | PM, backend, data, legal | Parity with legacy |
| 1. Shadow mode | M | Ad server reads feed in parallel | Backend, ad serving | Outputs match |
| 2. Pilot | S | One ops team, all new campaigns | PM, designer, ops | Above team baseline |
| 3. Team-by-team | M | Catalog becomes required | PM, ops enablement | All teams onboarded |
| 4. Default | S | Legacy process retired | Backend | All segments in catalog |

### Experiment: stepped wedge (prototype teams)

| Team | T1 | T2 | T3 | T4 |
| --- | --- | --- | --- | --- |
| ops-india | Control | On catalog | On catalog | On catalog |
| ops-na | Control | Control | On catalog | On catalog |
| data-science | Control | Control | Control | On catalog |

An A/B split is used only for guardrail metrics.

**Pause criteria:** guardrail breach or stale feed; the ad server uses the last cached version.

### Dependencies by phase

| Team | Phase | Needed for |
| --- | --- | --- |
| Legal, privacy | P0 | Sensitive list, size, consent |
| Context engine | P0 | IAB page categories |
| Identity, IT | P0 | SSO, service tokens |
| Data platform | P0–1 | Consent at match time |
| Ad serving | P1 | Read the sync feed |
| Ops leads | P0–2 | Pilot team |

### Open questions

| Question | Owner |
| --- | --- |
| Where do segments live today? | Ops leads |
| Who owns the sensitive list? | Legal |
| Can ad serving pull a feed? | Ad serving |
| How is consent applied today? | Data platform |
| Minimum size per market? | Legal |
| Does sales need definitions? | Sales |

**Next steps (weeks 1–2):** shadow ops on live briefs; map segment sources; assign a sensitive-list owner.

---

## 8. The prototype

A working implementation of the internal targeting segments API designed in the case study.
Node 22.13+. The console at `/` calls the same API that other tools would.

### What is real and what is simulated

| Part | Status |
| --- | --- |
| Catalog, drafts, versions, publish, rollback, retire, discard | Real, stored in the database |
| Policy checks (sensitive, purpose, minimum size, duplicates, consent) | Real, run on dry-run and again on publish |
| Sign-in | Real accounts with hashed passwords and expiring sessions; services use API keys |
| Roles and team permissions | Real, enforced in the API |
| Campaigns and in-use counts | Real; a segment can't be retired while campaigns use it |
| Sync feed for the ad server | Real cursor feed, with the consent each segment needs |
| Reach | Estimated by counting matches in a fixed sample of 100,000 synthetic users (`reach.js`); the sample itself is made up |
| Signals and sample data | Made up (`seed.js`) |
| Ad server | Simulated in the browser: it pulls the real feed and matches test requests |
| Analytics (`GET /v1/analytics`, Analytics page) | Real: North Star, active creators, activation, reuse, brief-to-live, first-attempt pass rate, blocked attempts, duplicates, stale segments, sync freshness, API error rate, override rate. Computed from segments, campaigns, the audit log, logged check runs and daily API counts |
| Analytics history | Eight weeks of seeded demo activity (`history.js`), disclosed in the response; console actions add to it |
| Campaign delivery (fill, CTR, eCPM, revenue) | Simulated, deterministic per campaign and week, labelled `simulated` |

### Run locally
    npm install
    npm start            # http://localhost:3000, SQLite in ./data
    npm test             # end-to-end API tests on SQLite
    TEST_DATABASE_URL=postgresql://... npm test   # same tests on Postgres

Environment: `PORT` (default 3000), `DATABASE_URL` (Postgres; if unset, SQLite at `DB_PATH`, default `./data/segments.db`),
`ADSERVER_KEY` and `REPORTING_KEY` (service API keys; defaults `demo-adserver`, `demo-viewer`).
The database seeds itself with demo data when empty.

Demo accounts: priya, rahul (creator, ops-india), dana (creator, ops-na), arjun (publisher, data-science), meera (admin). Password: `segments-demo`.

### Deploy (Render, free)
1. Create a free Postgres instance on Render, in the same region as the web service.
2. Deploy this repository as a web service (or New > Blueprint with `render.yaml`). Build: `npm ci --omit=dev`. Start: `npm start`.
3. Set `DATABASE_URL` on the web service to the database's Internal Database URL.
4. `GET /healthz` reports `"storage": "postgres"` when it is connected.

### Try it with curl
    TOKEN=$(curl -s -X POST https://<host>/v1/auth/login -H "Content-Type: application/json" \
      -d '{"username":"priya","password":"segments-demo"}' | sed -n 's/.*"token": "\([^"]*\)".*/\1/p')
    curl -s "https://<host>/v1/segments?q=india" -H "Authorization: Bearer $TOKEN"
    curl -s "https://<host>/v1/sync?since=c_0" -H "Authorization: Bearer demo-adserver"
