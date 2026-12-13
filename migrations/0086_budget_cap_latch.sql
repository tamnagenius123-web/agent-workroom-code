-- 0086 budget cap latch (U2.4a-CAP-LATCH). Additive and append-only.
-- OWNER-CAP-BREACH-RESET-20261213: after a cap breach the wallet stays refused until an explicit owner reset row exists.
-- OWNER-CAP-RESET-AUDIT-ONLY-20261213: each reset cites an owner_directives row; no signature. The reset writer lives in the gate repo.
CREATE TABLE budget_cap_breaches (breach_id TEXT PRIMARY KEY, seq INTEGER NOT NULL UNIQUE, actual_id TEXT NOT NULL UNIQUE, cap_micro_usd INTEGER NOT NULL, spent_micro_usd INTEGER NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE budget_cap_resets (breach_id TEXT PRIMARY KEY REFERENCES budget_cap_breaches(breach_id), directive_id TEXT NOT NULL REFERENCES owner_directives(id), idempotency_key TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL);
CREATE TRIGGER budget_cap_breaches_no_update BEFORE UPDATE ON budget_cap_breaches BEGIN SELECT RAISE(ABORT,'immutable'); END;
CREATE TRIGGER budget_cap_breaches_no_delete BEFORE DELETE ON budget_cap_breaches BEGIN SELECT RAISE(ABORT,'immutable'); END;
CREATE TRIGGER budget_cap_resets_no_update BEFORE UPDATE ON budget_cap_resets BEGIN SELECT RAISE(ABORT,'immutable'); END;
CREATE TRIGGER budget_cap_resets_no_delete BEFORE DELETE ON budget_cap_resets BEGIN SELECT RAISE(ABORT,'immutable'); END;
