ALTER TABLE sessions
  ADD COLUMN starts_manually boolean NOT NULL DEFAULT false,
  ADD COLUMN started_at timestamptz,
  ADD COLUMN started_pairs integer NOT NULL DEFAULT 5 CHECK (started_pairs BETWEEN 0 AND 5);

UPDATE sessions s SET started_pairs = (SELECT count(*) FROM pairs p WHERE p.session_id = s.id);

ALTER TABLE players
  ALTER COLUMN pair_id DROP NOT NULL,
  ALTER COLUMN start_speed DROP NOT NULL,
  ALTER COLUMN speed DROP NOT NULL,
  ALTER COLUMN budget DROP NOT NULL,
  ADD CONSTRAINT players_assignment_check CHECK (
    (pair_id IS NULL AND start_speed IS NULL AND speed IS NULL AND budget IS NULL AND NOT ready AND points IS NULL)
    OR (pair_id IS NOT NULL AND start_speed IS NOT NULL AND speed IS NOT NULL AND budget IS NOT NULL)
  );
