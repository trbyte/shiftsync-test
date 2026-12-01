# no-standard-layout fixture

This fixture has no standard server/, backend/, client/, frontend/, or db/ folder —
everything's loose at the root, with nonstandard file names. It exists only to test
the interactive backend/frontend/schema location fallback. Not used in the thesis
evaluation (see clearpass-pern/ for that).

## Seeded findings (after fallback resolves paths)

- **CR-1** — `ui-app.jsx` calls `GET /api/orders`; no such route in `app-server.js`
- **DR-2** — `app-server.js` inserts into column `name`; `tables.sql` declares it as `item_name`

## Manual test

```
node bin\shiftsync.js check test-fixtures\no-standard-layout
```

Expected: prompts for backend, frontend, and schema location since none auto-detect.

Answer with the file paths to confirm the fallback feeds into the scan.
The backend/frontend prompts resolve relative to the scan target; the schema prompt
resolves relative to your current working directory (repo root):

| Prompt | Answer |
|---|---|
| backend | `app-server.js` |
| frontend | `ui-app.jsx` |
| schema | `test-fixtures\no-standard-layout\tables.sql` |

After answering, the scan should report the CR-1 and DR-2 findings above.

Re-run and press Enter at each prompt to confirm the skip path still works and
produces only the auto-detection notice with 0 findings.
