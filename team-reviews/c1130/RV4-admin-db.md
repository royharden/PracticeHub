# RV4 independent administrator database review

**PASS** on product commit `763eef8041699d840eb129c600fb35267a5c11e2`. I ran each selected suite once on the explicitly handed-over synthetic, loopback-only fixture, with Node 24.18.0 and pnpm 11.9.0.

| Selection | Result |
| --- | --- |
| `pnpm --filter @practicehub/server exec vitest run --config vitest.db.config.ts src/activation-admin-host.db.test.ts` | Exit 0, 1 file, 5/5 |
| `pnpm --filter @practicehub/server exec vitest run --config vitest.db-throwaway.config.ts src/activation-admin-activated.db.test.ts` | Exit 0, 1 file, 2/2 |

The seeded suite observed the persisted revoked-proof denial, unchanged grant row version and event history, and the exact denial audit visible to Northwind and hidden from Riverbend. The activated copy observed the scaffolded-to-simulated grant, new event and success audit linked by event ID. On the restricted application connection, the same three keys returned 1/1/1 for Northwind and 0/0/0 for Riverbend. The repeat request produced one denial and no second transition.

Read-only snapshots before, between, and after matched the author's ordered values: 46 grants, 31 events, and four database catalog entries. The reviewer snapshots were also byte-identical to each other, and no disposable database or other template client remained. The named fixture was returned to its owner. This verdict covers the two administrator DB suites only.
