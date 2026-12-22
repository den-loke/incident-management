-- Affected components (#231): an incident can mark which status-page components
-- it affects. JSON array of component ids; [] = none marked (the default, and
-- what every existing incident reads as). While the incident is open and not a
-- drill, those components show as degraded on the Status page.
ALTER TABLE incidents ADD COLUMN components TEXT NOT NULL DEFAULT '[]';
