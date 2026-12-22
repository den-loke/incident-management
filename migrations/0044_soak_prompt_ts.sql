-- The soak-ended prompt's message ts (#357). Stored when the reminder sweep
-- posts "Soak ended. Resolve, or extend?", so whatever settles the question
-- (a resolve, a resolve request, a status change, a new soak) can rewrite the
-- prompt without its buttons. Cleared once the prompt has been rewritten.
ALTER TABLE incidents ADD COLUMN soak_prompt_ts TEXT;
