-- V1-05 checkout price list for the synthetic practice. No clinical or card data.
INSERT INTO catalog_cash.catalog_offer
  (tenant_id, offer_version_ref, catalog_version_ref, opaque_processor_sku_ref, amount_minor,
   currency, expires_at, component_lines, cancellation_policy_ref, refund_policy_ref, synthetic)
VALUES
  ('northwind-synthetic', 'offer-office-visit-v1', 'price-list-v1', 'sku-opaque-office-visit-v1',
   12500, 'USD', '2030-01-01T00:00:00Z',
   '[{"componentRef":"component-office-visit","quantity":1,"ownerRole":"clinician","entitlementKind":"single-service","fulfillmentKind":"service"}]'::jsonb,
   'policy-cancel-v1', 'policy-refund-v1', true),
  ('northwind-synthetic', 'offer-flu-vaccine-v1', 'price-list-v1', 'sku-opaque-flu-vaccine-v1',
   4500, 'USD', '2030-01-01T00:00:00Z',
   '[{"componentRef":"component-flu-vaccine","quantity":1,"ownerRole":"clinician","entitlementKind":"single-service","fulfillmentKind":"service"}]'::jsonb,
   'policy-cancel-v1', 'policy-refund-v1', true),
  ('northwind-synthetic', 'offer-lab-draw-v1', 'price-list-v1', 'sku-opaque-lab-draw-v1',
   3000, 'USD', '2030-01-01T00:00:00Z',
   '[{"componentRef":"component-lab-draw","quantity":1,"ownerRole":"clinician","entitlementKind":"single-service","fulfillmentKind":"service"}]'::jsonb,
   'policy-cancel-v1', 'policy-refund-v1', true)
ON CONFLICT (tenant_id, offer_version_ref) DO NOTHING;
