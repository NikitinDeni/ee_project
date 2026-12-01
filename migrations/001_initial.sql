CREATE TABLE experiments (
  id uuid PRIMARY KEY,
  name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE sessions (
  id uuid PRIMARY KEY,
  experiment_id uuid NOT NULL REFERENCES experiments(id),
  name text NOT NULL,
  rehearsal boolean NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  closed_at timestamptz
);

CREATE INDEX sessions_experiment_idx ON sessions(experiment_id);

CREATE TABLE pairs (
  id uuid PRIMARY KEY,
  session_id uuid NOT NULL REFERENCES sessions(id),
  number integer NOT NULL CHECK (number BETWEEN 1 AND 5),
  initial_budget integer NOT NULL CHECK (initial_budget IN (8, 12)),
  mode text NOT NULL CHECK (mode IN ('technical', 'tournament')),
  round integer NOT NULL DEFAULT 1 CHECK (round BETWEEN 1 AND 4),
  UNIQUE (session_id, number),
  UNIQUE (id, session_id)
);

CREATE TABLE players (
  id uuid PRIMARY KEY,
  pair_id uuid NOT NULL,
  session_id uuid NOT NULL,
  team text NOT NULL,
  token text NOT NULL UNIQUE,
  link_order integer NOT NULL CHECK (link_order BETWEEN 1 AND 10),
  start_speed integer NOT NULL CHECK (start_speed IN (0, 2)),
  speed integer NOT NULL CHECK (speed >= start_speed),
  budget integer NOT NULL CHECK (budget >= 0),
  ready boolean NOT NULL DEFAULT false,
  points integer CHECK (points >= 0),
  FOREIGN KEY (pair_id, session_id) REFERENCES pairs(id, session_id),
  UNIQUE (pair_id, start_speed),
  UNIQUE (id, pair_id),
  UNIQUE (session_id, team),
  UNIQUE (session_id, link_order)
);

CREATE TABLE moves (
  pair_id uuid NOT NULL,
  player_id uuid NOT NULL,
  round integer NOT NULL CHECK (round BETWEEN 1 AND 3),
  action text NOT NULL CHECK (action IN ('skip', 'refine', 'breakthrough')),
  cost integer,
  gain integer,
  budget_after integer CHECK (budget_after >= 0),
  speed_after integer,
  PRIMARY KEY (pair_id, player_id, round),
  FOREIGN KEY (player_id, pair_id) REFERENCES players(id, pair_id),
  CHECK (
    (cost IS NULL AND gain IS NULL AND budget_after IS NULL AND speed_after IS NULL)
    OR (cost IS NOT NULL AND gain IS NOT NULL AND budget_after IS NOT NULL AND speed_after IS NOT NULL)
  )
);
