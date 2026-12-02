-- O-08: Missing FK index on decider_decisions(local_album_id) for album deletes/merges.
CREATE INDEX IF NOT EXISTS idx_decider_decisions_album
  ON decider_decisions (local_album_id);
