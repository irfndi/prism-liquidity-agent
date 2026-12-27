-- One feedback row per (user, agent, hash): dedupe legacy duplicates then
-- replace the plain index with a unique one for atomic INSERT OR IGNORE.
DELETE FROM feedback
 WHERE rowid NOT IN (
   SELECT MIN(rowid) FROM feedback GROUP BY user_id, agent_id, hash
 );

DROP INDEX IF EXISTS idx_feedback_user_hash;
CREATE UNIQUE INDEX IF NOT EXISTS idx_feedback_user_hash
  ON feedback(user_id, agent_id, hash);
