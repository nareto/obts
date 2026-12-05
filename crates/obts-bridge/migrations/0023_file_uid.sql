-- Stable file references. Markdown uids live in the notes frontmatter (already
-- JSONB); canvas uids live in metadata.frontmatter, which is not retained as a
-- column, so non-Markdown files project their uid here. The expression index
-- serves uid resolution for notes, which trims the value exactly as a read does,
-- and the plain index the vault_files lookup.
--
-- Every row is invalidated once so existing canvases gain their uid: a
-- projected row is the only derived state that can carry it.
ALTER TABLE vault_files ADD COLUMN uid TEXT;
CREATE INDEX idx_vault_files_uid ON vault_files(uid) WHERE uid IS NOT NULL;
CREATE INDEX idx_notes_uid ON notes ((trim(frontmatter->>'uid')));
UPDATE vault_files SET projection_complete = FALSE;
