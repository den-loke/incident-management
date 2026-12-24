-- The confirm card of a resolve request (#580). Set while someone is posting the
-- card and kept once it is up; cleared when the post fails, so repeating the
-- request posts the card then, while a double click still gives one card (#233).
ALTER TABLE incident_resolution_requests ADD COLUMN card_claimed_at TEXT;
