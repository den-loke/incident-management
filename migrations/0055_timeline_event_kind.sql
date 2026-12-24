-- Timeline lines the app writes for something that happened (a lead taken or
-- handed over, an escalation, an automatic page, a severity, route, region or
-- component change, an alert attached, a resolve sign-off step) are marked
-- kind = 'event' (#602), so they are never taken for a person's update, e.g.
-- by time to acknowledge in Insights. Posted updates and summaries stay
-- kind = 'update'.
ALTER TABLE incident_updates ADD COLUMN kind TEXT NOT NULL DEFAULT 'update';

-- Existing event lines, recognised by the fixed wording the app writes them with.
UPDATE incident_updates SET kind = 'event'
 WHERE body LIKE 'Severity set to %'
    OR body LIKE 'Response set to %'
    OR body LIKE 'Response kept at %'
    OR body LIKE 'Alert added to this incident:%'
    OR body LIKE '% handed over from %'
    OR body LIKE 'Resolve requested by %'
    OR body LIKE 'Resolve confirmed by %'
    OR body LIKE 'Resolve request by %'
    OR body LIKE 'Affected regions set to %'
    OR body LIKE 'Affected components set to %';
