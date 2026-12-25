-- Migration: Thin Cloudflare Edge Plane Phase 0–1 (#896)
-- Created: 2026-12-26
--
-- * install_event_summary gains usage dimensions (runtime/arch/mode) so
--   anonymous opt-in usage pings can publish version adoption + Blood share.
-- * fleet_telemetry_events / fleet_telemetry_rollups hold validated, bucketed
--   fleet spool uploads (deduped per install) for k-anonymous public stats.
-- * heartbeat_instances backs the dead-man's-switch Cron Trigger watchdog.

ALTER TABLE install_event_summary ADD COLUMN runtime TEXT;
ALTER TABLE install_event_summary ADD COLUMN arch TEXT;
ALTER TABLE install_event_summary ADD COLUMN mode TEXT;

CREATE TABLE IF NOT EXISTS fleet_telemetry_events (
  id TEXT PRIMARY KEY,
  install_id TEXT NOT NULL,
  category TEXT NOT NULL,
  event_type TEXT NOT NULL,
  event_key TEXT NOT NULL,
  event_json TEXT NOT NULL,
  received_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(install_id, event_key)
);

CREATE INDEX IF NOT EXISTS idx_fleet_events_category
  ON fleet_telemetry_events(category, event_type);

CREATE TABLE IF NOT EXISTS fleet_telemetry_rollups (
  category TEXT NOT NULL,
  event_type TEXT NOT NULL,
  dimension TEXT NOT NULL,
  bucket TEXT NOT NULL,
  install_id TEXT NOT NULL,
  event_count INTEGER NOT NULL DEFAULT 1,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (category, event_type, dimension, bucket, install_id)
);

CREATE INDEX IF NOT EXISTS idx_fleet_rollups_dimension
  ON fleet_telemetry_rollups(category, dimension, bucket);

CREATE TABLE IF NOT EXISTS heartbeat_instances (
  instance_id TEXT PRIMARY KEY,
  mode TEXT NOT NULL DEFAULT 'live',
  status TEXT NOT NULL DEFAULT 'running',
  version TEXT,
  last_seen_at_ms INTEGER NOT NULL,
  first_seen_at_ms INTEGER NOT NULL,
  last_alert_at_ms INTEGER,
  alert_count INTEGER NOT NULL DEFAULT 0,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_heartbeat_stale
  ON heartbeat_instances(status, mode, last_seen_at_ms);
