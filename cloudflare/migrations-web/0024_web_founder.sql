-- Founder flag: aggregate analytics require BOTH ADMIN_EMAILS membership and
-- an invite-verified signup. Existing rows default to 0; the operator grants
-- access explicitly (see cloudflare/README.md → "Public web worker").
ALTER TABLE web_users ADD COLUMN is_founder INTEGER NOT NULL DEFAULT 0;
