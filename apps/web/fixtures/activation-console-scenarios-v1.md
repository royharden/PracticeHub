# Activation console synthetic scenario corpus v1

Owner PH7-D128 / 0688. Normal mode; Dirty Mode OFF.

These 12 scenarios are declarative acceptance inputs, not evidence of a passing journey. Behavioral tests, renderer execution, command invocation and integrated consumption are NOT_RUN. Only no-effect JSON syntax inspection is authorized here.

initialSnapshot and resolved refresh.snapshot follow ActivationConsoleSnapshotV1. Request actions contain exactly tenantId, moduleId, targetState, evidenceIds and approvalIds; responses contain status and reasons. DisplayInputs and expected are corpus metadata, not additions to the production DTO or port. A missing response means no resolved port response is supplied. Display actions make no request.

All identifiers require explicit synthetic seeding/mapping by the later harness. Handcrafted permitted values and proof IDs establish no registry membership, valid evidence, approval or authority. The current enforced draft floor is distinct from the future graduated matrix FWD-GOV-011-MATRIX. Synthetic fixture reasons are fixture text; semantic reason expectations are labelled.

Accepted triggers refresh, never optimistic activation. Pending/refused/failed or mismatched refresh retains the last trusted state. Trusted tenant binding is independent of request and response. ACSC-010 contains foreign synthetic input solely to expect rejection; it must never be rendered. Requirements remain visible when satisfied. Hostile text is inert: inspect expectations without executing payloads.

## Complete scenario index

| ID | Scenario | Expected observation |
| --- | --- | --- |
| ACSC-001 | Permitted request awaiting response | Permitted request; scaffolded until response and authoritative refresh. |
| ACSC-002 | Accepted response requires authoritative refresh | Accepted retains scaffolded before refresh; trusted refresh permits simulated display. |
| ACSC-003 | Missing evidence | Evidence/rollback requirement and refusal visible; no submission. |
| ACSC-004 | Missing independent approval | Approval requirement visible; shadow retained; no submission. |
| ACSC-005 | Forbidden transition | Illegal disabled-to-active denied; disabled retained. |
| ACSC-006 | Cross-tenant request rejected before dispatch | Trusted tenant binding rejects request; zero port calls; no foreign data rendered. |
| ACSC-007 | Pending response | Pending reason visible; scaffolded retained. |
| ACSC-008 | Fresh command refusal despite permitted preview | Command refusal reason visible despite permitted preview; scaffolded retained. |
| ACSC-009 | Accepted response with failed refresh | Refresh error visible; scaffolded retained despite accepted response. |
| ACSC-010 | Foreign-tenant refresh rejected | Foreign-tenant refresh rejected; retain trusted snapshot; no foreign module rendered. |
| ACSC-011 | Hostile display text stays inert | Hostile labels and reasons rendered as text; no executable markup or handlers. |
| ACSC-012 | Satisfied requirements remain visible | Satisfied requirements remain visible; nonempty requirement arrays alone do not imply refusal. |

## Future validation — NOT_RUN

After a separate INT integration grant, RV first confirms the completed D129 harness, explicit corpus consumption, exports/adapter bindings and any required port admission. Proposed command: pnpm --filter @practicehub/web exec playwright test e2e/activation-console-view.test.ts. It was NOT_RUN here; an authorized reviewer may need the corrected actual harness command. No port, server, DB, install or product import was used.

## Forward reconciliation

D129 is the downstream consumer under a later INT grant. Reconcile actual frozen 077A/B types and behavior; no assertion that the current frozen renderer implements every expectation. 077A READY: requests/READY-D128-NEXT-WP077-readmodel-r1.json, SHA256 34d6c78d3ec111f009cc6e58787b0fc3db3c84d55333e51c3df47988c96c7504. Shared exports/server adapter, full approval matrix, independent RV and product acceptance remain separate obligations.
