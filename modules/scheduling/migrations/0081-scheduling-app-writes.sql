-- V1-03 schedule. The front desk books, moves and cancels through the restricted app role.
-- 0076 left that role read-only on appointments and 0077 added only UPDATE on reservations.
-- Tenant row-level security on both tables is unchanged. Re-runnable.

GRANT INSERT, UPDATE ON TABLE sched.appointment TO module_scheduling;
GRANT INSERT ON TABLE sched.resource_reservation TO module_scheduling;
