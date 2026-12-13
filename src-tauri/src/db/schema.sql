-- Shelf library schema, version 1.
-- Applied when the database opens (see src-tauri/src/db/mod.rs).
-- Every statement is idempotent, so opening an existing library is safe.
--
-- Ratings are intentionally left alone by later rescans. The upsert in
-- db/mod.rs updates metadata and does not assign `rating`.

CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY,
    applied_at INTEGER NOT NULL
);

-- Small key/value store for local app state: the trial clock and the licence.
-- Values are plain strings; callers decide how to parse them.
CREATE TABLE IF NOT EXISTS app_state (
    key        TEXT PRIMARY KEY,
    value      TEXT NOT NULL,
    updated_at INTEGER NOT NULL
);

-- One row per source volume that should be copied to the backup destination.
CREATE TABLE IF NOT EXISTS backup_rules (
    id                 INTEGER PRIMARY KEY AUTOINCREMENT,
    source_fingerprint TEXT NOT NULL UNIQUE,
    source_label       TEXT,
    enabled            INTEGER NOT NULL DEFAULT 1,
    created_at         INTEGER NOT NULL,
    last_run_at        INTEGER
);

-- History of backup runs, newest first when queried.
CREATE TABLE IF NOT EXISTS backup_runs (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    rule_id     INTEGER REFERENCES backup_rules(id) ON DELETE CASCADE,
    started_at  INTEGER NOT NULL,
    finished_at INTEGER,
    state       TEXT NOT NULL,
    copied      INTEGER NOT NULL DEFAULT 0,
    skipped     INTEGER NOT NULL DEFAULT 0,
    failed      INTEGER NOT NULL DEFAULT 0,
    bytes       INTEGER NOT NULL DEFAULT 0,
    message     TEXT
);

-- Per-file ledger so re-runs only copy what is new or changed.
CREATE TABLE IF NOT EXISTS backup_files (
    rule_id              INTEGER NOT NULL REFERENCES backup_rules(id) ON DELETE CASCADE,
    source_relative_path TEXT NOT NULL,
    target_path          TEXT NOT NULL,
    size                 INTEGER NOT NULL,
    modified_at          INTEGER NOT NULL,
    copied_at            INTEGER NOT NULL,
    PRIMARY KEY (rule_id, source_relative_path)
);

CREATE TABLE IF NOT EXISTS volumes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    fingerprint TEXT NOT NULL UNIQUE,
    label TEXT NOT NULL,
    last_mount TEXT NOT NULL,
    last_seen_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS watched_roots (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    path TEXT NOT NULL UNIQUE,
    volume_id INTEGER REFERENCES volumes(id),
    relative_path TEXT,
    added_at INTEGER NOT NULL
);

-- One row per media file Shelf has seen.
-- file_path      absolute path on this machine
-- content_hash   lowercase SHA-256 of the file bytes
-- file_size      size in bytes
-- created_at     creation time, unix seconds, when the OS provides one
-- modified_at    modification time, unix seconds
-- indexed_at     when Shelf last wrote this row, unix seconds
-- rating         0 through 5, or NULL when the file is unrated
-- media_kind     image, video, or raw
-- exif_json      selected EXIF fields as JSON, or NULL
-- captured_at    capture time from EXIF or XMP, unix seconds, or NULL
-- thumbnail_path low-res JPEG preview written by Shelf, or NULL
-- flag           pick, reject, or NULL
-- vision_at      when the local vision pass last finished, unix seconds, or NULL
CREATE TABLE IF NOT EXISTS media_files (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    file_path TEXT NOT NULL UNIQUE,
    content_hash TEXT,
    file_size INTEGER NOT NULL,
    created_at INTEGER,
    modified_at INTEGER NOT NULL,
    indexed_at INTEGER NOT NULL,
    rating INTEGER CHECK (rating IS NULL OR (rating BETWEEN 0 AND 5)),
    media_kind TEXT NOT NULL,
    exif_json TEXT,
    captured_at INTEGER,
    thumbnail_path TEXT,
    flag TEXT CHECK (flag IS NULL OR flag IN ('pick', 'reject')),
    vision_at INTEGER,
    color_label TEXT CHECK (color_label IS NULL OR color_label IN ('red', 'yellow', 'green', 'blue', 'purple')),
    rotation INTEGER NOT NULL DEFAULT 0,
    notes TEXT,
    keywords TEXT,
    develop_json TEXT,
    volume_id INTEGER REFERENCES volumes(id),
    relative_path TEXT,
    cull_hint TEXT,
    mark_in_ms INTEGER,
    mark_out_ms INTEGER,
    video_json TEXT
);

CREATE TABLE IF NOT EXISTS albums (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS album_members (
    album_id INTEGER NOT NULL REFERENCES albums(id) ON DELETE CASCADE,
    media_id INTEGER NOT NULL REFERENCES media_files(id) ON DELETE CASCADE,
    PRIMARY KEY (album_id, media_id)
);

-- A person cluster. `name` stays NULL until someone names the cluster.
CREATE TABLE IF NOT EXISTS people (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT,
    created_at INTEGER NOT NULL
);

-- One detected face. The embedding is 128 little-endian f32 values from SFace.
CREATE TABLE IF NOT EXISTS faces (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    media_id INTEGER NOT NULL REFERENCES media_files(id) ON DELETE CASCADE,
    person_id INTEGER REFERENCES people(id) ON DELETE SET NULL,
    x REAL NOT NULL,
    y REAL NOT NULL,
    width REAL NOT NULL,
    height REAL NOT NULL,
    confidence REAL NOT NULL,
    embedding BLOB NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_faces_media_id ON faces (media_id);
CREATE INDEX IF NOT EXISTS idx_faces_person_id ON faces (person_id);

-- Subject and scene tags. kind is pet, wildlife, animal, scene, or object.
CREATE TABLE IF NOT EXISTS media_labels (
    media_id INTEGER NOT NULL REFERENCES media_files(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    label TEXT NOT NULL,
    score REAL NOT NULL,
    PRIMARY KEY (media_id, kind, label)
);

CREATE INDEX IF NOT EXISTS idx_media_files_modified_at
    ON media_files (modified_at DESC);

-- idx_media_files_captured_at is created in migrate(), after older libraries
-- receive the captured_at column. Creating it here fails on those files
-- because CREATE TABLE IF NOT EXISTS leaves the old table unchanged.

CREATE INDEX IF NOT EXISTS idx_media_files_rating
    ON media_files (rating);

CREATE INDEX IF NOT EXISTS idx_media_files_content_hash
    ON media_files (content_hash);

-- One visual embedding per frame. The values are little-endian f32 scores
-- from the in-process ONNX classifier and the pixel rules, one per concept.
CREATE TABLE IF NOT EXISTS media_embeddings (
    media_id INTEGER PRIMARY KEY REFERENCES media_files(id) ON DELETE CASCADE,
    embedding BLOB NOT NULL
);

-- Local AI groupings. kind is burst (a short sequence), semantic (an
-- automatic scene or object label), or person (a face cluster).
CREATE TABLE IF NOT EXISTS clusters (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL CHECK (kind IN ('burst', 'semantic', 'person')),
    label TEXT NOT NULL,
    summary TEXT,
    score REAL NOT NULL DEFAULT 0,
    source_id INTEGER,
    created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS cluster_members (
    cluster_id INTEGER NOT NULL REFERENCES clusters(id) ON DELETE CASCADE,
    media_id INTEGER NOT NULL REFERENCES media_files(id) ON DELETE CASCADE,
    rank INTEGER NOT NULL DEFAULT 0,
    score REAL,
    PRIMARY KEY (cluster_id, media_id)
);

CREATE INDEX IF NOT EXISTS idx_cluster_members_media
    ON cluster_members (media_id);

-- Searchable caption tags written by the local vision pass.
CREATE TABLE IF NOT EXISTS media_captions (
    media_id INTEGER NOT NULL REFERENCES media_files(id) ON DELETE CASCADE,
    tag TEXT NOT NULL,
    caption TEXT,
    score REAL NOT NULL,
    PRIMARY KEY (media_id, tag)
);

CREATE INDEX IF NOT EXISTS idx_media_captions_tag
    ON media_captions (tag);

INSERT INTO schema_migrations (version, applied_at)
SELECT 1, CAST(strftime('%s', 'now') AS INTEGER)
WHERE NOT EXISTS (
    SELECT 1 FROM schema_migrations WHERE version = 1
);

INSERT INTO schema_migrations (version, applied_at)
SELECT 2, CAST(strftime('%s', 'now') AS INTEGER)
WHERE NOT EXISTS (
    SELECT 1 FROM schema_migrations WHERE version = 2
);
