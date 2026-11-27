-- Core admin additions: login rate limiting and resumable multipart uploads.

-- Failed sign-in attempts, counted per IP + identifier and per IP (rows older than a day are pruned
-- on the next sign-in attempt).
CREATE TABLE login_attempts (
  id  INTEGER PRIMARY KEY,
  ip  TEXT NOT NULL,
  ident TEXT NOT NULL,
  ts  TEXT NOT NULL
);
CREATE INDEX idx_login_attempts_ip_ts ON login_attempts(ip, ts);
CREATE INDEX idx_login_attempts_ts ON login_attempts(ts);

-- Extra details for in-progress uploads so an interrupted upload can be resumed.
ALTER TABLE uploads ADD COLUMN filename TEXT NOT NULL DEFAULT '';
ALTER TABLE uploads ADD COLUMN content_type TEXT NOT NULL DEFAULT '';
ALTER TABLE uploads ADD COLUMN size INTEGER NOT NULL DEFAULT 0;
ALTER TABLE uploads ADD COLUMN part_size INTEGER NOT NULL DEFAULT 0;

-- Parts already stored in R2 (the R2 binding cannot list the parts of a multipart upload).
CREATE TABLE upload_parts (
  upload_id   TEXT NOT NULL REFERENCES uploads(id) ON DELETE CASCADE,
  part_number INTEGER NOT NULL,
  etag        TEXT NOT NULL,
  size        INTEGER NOT NULL,
  PRIMARY KEY (upload_id, part_number)
);
