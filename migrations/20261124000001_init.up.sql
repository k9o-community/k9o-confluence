-- k9o-confluence 1.0.0: initial schema (7 tables).
--
-- Tables live in the per-project extension schema; the platform applicator wraps this migration with the search path.
-- An Atlassian account id is never stored: a person is an email, or NULL when none could be read.

CREATE TABLE confluence_events (
  event_id     TEXT PRIMARY KEY,
  event_type   TEXT NOT NULL,
  entity_kind  TEXT NOT NULL DEFAULT '',
  page_id      TEXT NOT NULL DEFAULT '',
  comment_id   TEXT NOT NULL DEFAULT '',
  space_key    TEXT NOT NULL DEFAULT '',
  cloud_id     TEXT NOT NULL DEFAULT '',
  payload      JSONB NOT NULL,
  received_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX confluence_events_by_page ON confluence_events (page_id, received_at DESC);
CREATE INDEX confluence_events_by_type ON confluence_events (event_type, received_at DESC);

CREATE TABLE confluence_spaces (
  cloud_id       TEXT NOT NULL,
  space_key      TEXT NOT NULL,
  space_id       TEXT NOT NULL DEFAULT '',
  name           TEXT NOT NULL DEFAULT '',
  status         TEXT NOT NULL DEFAULT 'current',
  last_event_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (cloud_id, space_key)
);

CREATE TABLE confluence_pages (
  cloud_id            TEXT NOT NULL,
  page_id             TEXT NOT NULL,
  space_key           TEXT NOT NULL DEFAULT '',
  title               TEXT NOT NULL DEFAULT '',
  content_type        TEXT NOT NULL DEFAULT 'page',
  status              TEXT NOT NULL DEFAULT 'current',
  version             INTEGER NOT NULL DEFAULT 0,
  created_at_seconds  BIGINT NOT NULL DEFAULT 0,
  updated_at_seconds  BIGINT NOT NULL DEFAULT 0,
  last_event_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (cloud_id, page_id)
);

CREATE INDEX confluence_pages_by_space ON confluence_pages (cloud_id, space_key, status);

-- The creator and the last editor of a page, by email (role: creator | last_editor).
CREATE TABLE confluence_page_people (
  cloud_id  TEXT NOT NULL,
  page_id   TEXT NOT NULL,
  role      TEXT NOT NULL,
  email     TEXT,
  PRIMARY KEY (cloud_id, page_id, role)
);

-- One row per page version a delivery reported: the edit history, attributed to the editor's email when it could be read.
CREATE TABLE confluence_page_versions (
  cloud_id            TEXT NOT NULL,
  page_id             TEXT NOT NULL,
  version             INTEGER NOT NULL,
  editor_email        TEXT,
  modified_at_seconds BIGINT NOT NULL DEFAULT 0,
  update_trigger      TEXT NOT NULL DEFAULT '',
  event_id            TEXT NOT NULL DEFAULT '',
  recorded_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (cloud_id, page_id, version)
);

-- The body of the page as Confluence returned it (storage format) at the version named, when the connected credential could fetch it.
CREATE TABLE confluence_page_bodies (
  cloud_id        TEXT NOT NULL,
  page_id         TEXT NOT NULL,
  version         INTEGER NOT NULL DEFAULT 0,
  author_email    TEXT,
  body            TEXT NOT NULL DEFAULT '',
  body_format     TEXT NOT NULL DEFAULT 'storage',
  body_truncated  BOOLEAN NOT NULL DEFAULT false,
  fetched_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (cloud_id, page_id)
);

CREATE TABLE confluence_comments (
  cloud_id            TEXT NOT NULL,
  comment_id          TEXT NOT NULL,
  page_id             TEXT NOT NULL DEFAULT '',
  parent_type         TEXT NOT NULL DEFAULT '',
  space_key           TEXT NOT NULL DEFAULT '',
  author_email        TEXT,
  status              TEXT NOT NULL DEFAULT 'current',
  created_at_seconds  BIGINT NOT NULL DEFAULT 0,
  updated_at_seconds  BIGINT NOT NULL DEFAULT 0,
  last_event_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (cloud_id, comment_id)
);

CREATE INDEX confluence_comments_by_page ON confluence_comments (cloud_id, page_id, created_at_seconds DESC);
