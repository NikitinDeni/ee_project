ALTER TABLE sessions
  ADD COLUMN join_code text UNIQUE,
  ADD COLUMN recruiting boolean NOT NULL DEFAULT false,
  ADD CONSTRAINT sessions_recruitment_check CHECK (
    NOT recruiting OR (join_code IS NOT NULL AND closed_at IS NULL)
  );

ALTER TABLE players
  ADD COLUMN claimed_at timestamptz,
  ADD UNIQUE (id, session_id);

-- Players who passed the quiz before this migration already hold their seats.
UPDATE players SET claimed_at = now() WHERE ready;

CREATE TABLE browser_seats (
  session_id uuid NOT NULL,
  browser_hash text NOT NULL,
  player_id uuid NOT NULL,
  PRIMARY KEY (session_id, browser_hash),
  FOREIGN KEY (player_id, session_id) REFERENCES players(id, session_id)
);
