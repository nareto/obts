-- Wikilinks are resolved to notes when the graph is read, not when the linking
-- note is projected, so a link follows its target through creation, moves and
-- renames without rewriting the linking note's rows. `links.target_id` holds
-- the link path as written (no alias, heading or block reference); resolution
-- only needs the notes whose case-folded file name the link can name, which
-- these keys select.
ALTER TABLE links ADD COLUMN basename_key TEXT;
ALTER TABLE notes ADD COLUMN basename_key TEXT;
CREATE INDEX idx_links_basename_key ON links (basename_key);
CREATE INDEX idx_notes_basename_key ON notes (basename_key);
-- Existing rows hold the raw link text and no keys: every file is projected
-- again so its links and its own key are written the new way.
UPDATE vault_files SET projection_complete = FALSE;
