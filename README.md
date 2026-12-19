# Segments API (case study prototype)

A working implementation of the internal targeting segments API designed in the case study.
Node 22.13+. The console at `/` calls the same API that other tools would.

## What is real and what is simulated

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

## Run locally
    npm install
    npm start            # http://localhost:3000, SQLite in ./data
    npm test             # end-to-end API tests on SQLite
    TEST_DATABASE_URL=postgresql://... npm test   # same tests on Postgres

Environment: `PORT` (default 3000), `DATABASE_URL` (Postgres; if unset, SQLite at `DB_PATH`, default `./data/segments.db`),
`ADSERVER_KEY` and `REPORTING_KEY` (service API keys; defaults `demo-adserver`, `demo-viewer`).
The database seeds itself with demo data when empty.

Demo accounts: priya, rahul (creator, ops-india), dana (creator, ops-na), arjun (publisher, data-science), meera (admin). Password: `segments-demo`.

## Deploy (Render, free)
1. Create a free Postgres instance on Render, in the same region as the web service.
2. Deploy this repository as a web service (or New > Blueprint with `render.yaml`). Build: `npm ci --omit=dev`. Start: `npm start`.
3. Set `DATABASE_URL` on the web service to the database's Internal Database URL.
4. `GET /healthz` reports `"storage": "postgres"` when it is connected.

## Try it with curl
    TOKEN=$(curl -s -X POST https://<host>/v1/auth/login -H "Content-Type: application/json" \
      -d '{"username":"priya","password":"segments-demo"}' | sed -n 's/.*"token": "\([^"]*\)".*/\1/p')
    curl -s "https://<host>/v1/segments?q=india" -H "Authorization: Bearer $TOKEN"
    curl -s "https://<host>/v1/sync?since=c_0" -H "Authorization: Bearer demo-adserver"
