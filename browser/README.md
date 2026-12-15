# Browser laboratory

[Open the live lab](https://harrisong.github.io/incident-graph/lab/) · [Architecture and exact backend boundaries](../docs/browser-lab.md)

Three real PostgreSQL/WASM engines, all twelve fault families, actual pg_dump/SQL restore, read-only SQL investigation, evidence scoring, and independently replayed repair plans. Execution stays in the browser; a static host serves the assets.

From the repository root:

```bash
npm ci --prefix browser
npm run build --prefix browser
python3 -m http.server 8080 --directory build/site
# Open http://localhost:8080/lab/
```

Development: `npm run dev --prefix browser`.

Tests: `npm exec --prefix browser -- playwright install chromium`, then `npm test --prefix browser`. On Linux CI, use `npx playwright install --with-deps chromium` from this directory. The suite starts a static HTTP server and drives real Chromium; no database server or Docker is involved.

Dependencies are pinned in `package-lock.json`. PostgreSQL and pg_dump come from Electric's PGlite projects. Application code is MIT licensed; bundled dependency notices are included in the generated site. See [THIRD_PARTY_NOTICES.txt](THIRD_PARTY_NOTICES.txt).
