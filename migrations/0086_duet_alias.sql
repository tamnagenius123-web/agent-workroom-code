-- Additive: @mention aliases for agent:claude-duet (Claude Duet, owner request 2026-12-17). Idempotent; never repoints an existing alias.
INSERT OR IGNORE INTO agent_aliases(alias, principal_id) VALUES ('duet','agent:claude-duet'),('듀엣','agent:claude-duet'),('claude-duet','agent:claude-duet');
