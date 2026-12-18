# Segments API (case study prototype)

A minimal, real implementation of the internal targeting segments API designed in the case study.
Node 22.13+ with no dependencies; data is stored in SQLite (`node:sqlite`). The console at `/` calls the API.

## Run locally
    npm start            # http://localhost:3000
    npm test             # 11 end-to-end API tests

Environment: `PORT` (default 3000), `DB_PATH` (default `./data/segments.db`). The database seeds itself with illustrative data when empty.

## Deploy (Render, free)
1. Push this folder to a GitHub repository.
2. On render.com: New > Blueprint, pick the repository. `render.yaml` sets everything up.
3. Open the service URL. Note: on the free plan the disk is not persistent, so data returns to the seed after a restart or redeploy.

## Try it with curl
    curl -s https://<host>/v1/segments?q=auto -H "Authorization: Bearer demo-ops"
    curl -s "https://<host>/v1/sync?since=c_0" -H "Authorization: Bearer demo-adserver"

Demo tokens: demo-ops, demo-datasci, demo-admin, demo-viewer, demo-adserver.
