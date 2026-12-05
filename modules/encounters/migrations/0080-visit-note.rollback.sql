-- Rollback of 0080-visit-note.sql. Leaves the schema and role for other encounters objects.
DROP TABLE IF EXISTS encounters.visit_note;
DROP TABLE IF EXISTS encounters.visit;
