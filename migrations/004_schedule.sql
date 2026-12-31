ALTER TABLE runs ADD COLUMN dispatch_state TEXT CHECK (dispatch_state IS NULL OR dispatch_state IN (
  'PAUSE_REQUESTED', 'PAUSED_MANUAL', 'PAUSED_QUOTA', 'WAITING_HUMAN', 'WAITING_BREAKPOINT'
));

CREATE TABLE run_schedules (
  run_id TEXT PRIMARY KEY REFERENCES runs(id),
  document TEXT NOT NULL CHECK (json_valid(document))
) STRICT;

CREATE TABLE activation_waits (
  activation_id TEXT NOT NULL REFERENCES activations(id),
  run_id TEXT NOT NULL REFERENCES runs(id),
  kind TEXT NOT NULL CHECK (kind IN ('approval', 'breakpoint')),
  document TEXT NOT NULL CHECK (json_valid(document)),
  PRIMARY KEY (activation_id, kind)
) STRICT;
CREATE INDEX activation_waits_run ON activation_waits(run_id);

CREATE TABLE resource_leases (
  resource_key TEXT PRIMARY KEY,
  attempt_id TEXT NOT NULL REFERENCES attempts(id)
) STRICT;

CREATE TABLE attempt_usage (
  attempt_id TEXT PRIMARY KEY REFERENCES attempts(id),
  document TEXT NOT NULL CHECK (json_valid(document))
) STRICT;
