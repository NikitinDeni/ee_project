-- Backfill old sessions as version 1. Old app instances also use this default until replaced.
ALTER TABLE sessions ADD COLUMN rules_version integer NOT NULL DEFAULT 1
  CHECK (rules_version IN (1, 2));

-- A pair stores the next round, so 4 and 5 are terminal states for versions 1 and 2.
ALTER TABLE pairs DROP CONSTRAINT pairs_initial_budget_check,
  DROP CONSTRAINT pairs_round_check,
  ADD CONSTRAINT pairs_initial_budget_check CHECK (initial_budget IN (8, 10, 12)),
  ADD CONSTRAINT pairs_round_check CHECK (round BETWEEN 1 AND 5);

ALTER TABLE moves DROP CONSTRAINT moves_round_check,
  ADD CONSTRAINT moves_round_check CHECK (round BETWEEN 1 AND 4);
