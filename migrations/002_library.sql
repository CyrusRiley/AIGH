
CREATE TABLE component_revisions (
  component_id TEXT NOT NULL,
  revision_id TEXT NOT NULL,
  document TEXT NOT NULL CHECK (json_valid(document)),
  PRIMARY KEY (component_id, revision_id)
) STRICT;

CREATE TABLE identity_revisions (
  template_id TEXT NOT NULL,
  revision_id TEXT NOT NULL,
  document TEXT NOT NULL CHECK (json_valid(document)),
  PRIMARY KEY (template_id, revision_id)
) STRICT;
