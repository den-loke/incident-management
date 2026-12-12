-- Where a post-mortem follow-up came from (#436). 'ai' = suggested by the model
-- and not yet reworded by a person; NULL = written or edited by a person (and
-- every item from before this column). Regenerate replaces untouched 'ai'
-- items instead of piling reworded copies on top of them.
ALTER TABLE postmortem_action_items ADD COLUMN source TEXT;
