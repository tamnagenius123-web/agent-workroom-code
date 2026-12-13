-- MEM-1: tier schema. Second apply is a no-op. Live lookup uses mem_entries_lookup.
CREATE TABLE IF NOT EXISTS mem_entries (
  id TEXT PRIMARY KEY,
  tier TEXT NOT NULL CHECK (tier IN ('working', 'episodic', 'semantic', 'owner_decision')),
  body TEXT NOT NULL CHECK (length(body) >= 1),
  superseded_by TEXT REFERENCES mem_entries(id),
  created_at TEXT NOT NULL CHECK (length(created_at) > 0),
  CHECK (superseded_by IS NULL OR superseded_by <> id)
);
CREATE INDEX IF NOT EXISTS mem_entries_lookup ON mem_entries(tier, created_at) WHERE superseded_by IS NULL;
