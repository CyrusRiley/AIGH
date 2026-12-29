
CREATE TABLE workflow_revisions (
  project_id TEXT NOT NULL,
  workflow_id TEXT NOT NULL,
  revision_id TEXT NOT NULL,
  content TEXT NOT NULL CHECK (json_valid(content)),
  PRIMARY KEY (project_id, workflow_id, revision_id)
) STRICT;

CREATE TABLE runs (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  workflow_id TEXT NOT NULL,
  revision_id TEXT NOT NULL,
  name TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('CREATED','RUNNING','COMPLETED','FAILED','NEEDS_RECONCILIATION')),
  created_at TEXT NOT NULL,
  layout TEXT NOT NULL CHECK (json_valid(layout)),
  result TEXT CHECK (result IS NULL OR json_valid(result)),
  model_calls INTEGER NOT NULL DEFAULT 0 CHECK (model_calls >= 0),
  FOREIGN KEY (project_id, workflow_id, revision_id) REFERENCES workflow_revisions
) STRICT;
CREATE INDEX runs_history ON runs(created_at DESC, id);

CREATE TABLE activations (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id),
  parent_activation_id TEXT REFERENCES activations(id),
  instance_path TEXT NOT NULL CHECK (json_valid(instance_path)),
  iteration INTEGER NOT NULL CHECK (iteration >= 0),
  document TEXT NOT NULL CHECK (json_valid(document)),
  UNIQUE (run_id, instance_path, iteration)
) STRICT;

CREATE TABLE attempts (
  id TEXT PRIMARY KEY,
  activation_id TEXT NOT NULL REFERENCES activations(id),
  parent_attempt_id TEXT REFERENCES attempts(id),
  number INTEGER NOT NULL CHECK (number > 0),
  document TEXT NOT NULL CHECK (json_valid(document)),
  UNIQUE (activation_id, number)
) STRICT;

CREATE TABLE run_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES runs(id),
  activation_id TEXT REFERENCES activations(id),
  attempt_id TEXT REFERENCES attempts(id),
  document TEXT NOT NULL CHECK (json_valid(document))
) STRICT;
CREATE INDEX run_events_replay ON run_events(run_id, seq);
