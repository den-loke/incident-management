-- The automatic 15-minute summaries are marked kind = 'summary' (#616): they
-- still post and show as before, but are no longer an update from a person,
-- so they neither reset the "no update" reminder clock nor count as
-- acknowledging the incident (MTTA).
--
-- Past auto summaries, found by their audit row (incident.summary.auto is
-- written right after the summary is stored). A person's update starts with
-- "<@U…>:" and a status change with "Status ", so neither is caught.
UPDATE incident_updates SET kind = 'summary'
 WHERE kind = 'update'
   AND body NOT LIKE '<@%'
   AND body NOT LIKE 'Status %'
   AND body NOT LIKE 'Incident resolved%'
   AND EXISTS (
     SELECT 1 FROM audit_log a
      WHERE a.action = 'incident.summary.auto'
        AND a.target_type = 'incident'
        AND a.target_id = incident_updates.incident_id
        AND a.at >= incident_updates.created_at
        AND (julianday(a.at) - julianday(incident_updates.created_at)) * 86400 <= 30
   );
