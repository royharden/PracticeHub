-- V1-03 schedule: returns the app role to read-only appointments. Booked rows are kept.

REVOKE INSERT, UPDATE ON TABLE sched.appointment FROM module_scheduling;
REVOKE INSERT ON TABLE sched.resource_reservation FROM module_scheduling;
