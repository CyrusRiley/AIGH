CREATE TABLE data_assets (
  id TEXT PRIMARY KEY, document TEXT NOT NULL
);
CREATE TABLE data_revisions (
  id TEXT PRIMARY KEY, asset_id TEXT NOT NULL REFERENCES data_assets(id),
  document TEXT NOT NULL, pinned INTEGER NOT NULL DEFAULT 0, stale INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX data_revisions_asset ON data_revisions(asset_id);

CREATE TABLE tool_revisions (
  tool_id TEXT NOT NULL, revision_id TEXT NOT NULL,
  document TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY(tool_id, revision_id)
);
CREATE VIRTUAL TABLE tool_search USING fts5(tool_id UNINDEXED, revision_id UNINDEXED,
  name, tags, description, tokenize='trigram');

CREATE TABLE program_records (
  attempt_id TEXT PRIMARY KEY REFERENCES attempts(id), document TEXT NOT NULL
);
CREATE TABLE program_cache (
  signature TEXT PRIMARY KEY, attempt_id TEXT NOT NULL REFERENCES attempts(id),
  document TEXT NOT NULL, stale INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE program_inputs (
  attempt_id TEXT NOT NULL REFERENCES attempts(id), revision_id TEXT NOT NULL REFERENCES data_revisions(id),
  PRIMARY KEY(attempt_id, revision_id)
);
CREATE INDEX program_input_revision ON program_inputs(revision_id);
CREATE TABLE program_outputs (
  attempt_id TEXT NOT NULL REFERENCES attempts(id), revision_id TEXT NOT NULL REFERENCES data_revisions(id),
  PRIMARY KEY(attempt_id, revision_id)
);
