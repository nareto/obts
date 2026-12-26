-- Search metadata of canvases and Bases. Search returns every file Obsidian
-- shows as a document, so the files without a `notes` row carry what the note
-- filters read, in columns named as in `notes`: the file stem as title with its
-- two normalized forms, and the canvas `metadata.frontmatter`. All four stay
-- NULL for Markdown, which search reads from `notes`: a title marks the rows
-- search takes from this table.
ALTER TABLE vault_files ADD COLUMN title TEXT;
ALTER TABLE vault_files ADD COLUMN policy_title_ascii TEXT;
ALTER TABLE vault_files ADD COLUMN lexical_title TEXT;
ALTER TABLE vault_files ADD COLUMN frontmatter JSONB;
-- A canvas body is not retained, so only a new projection can fill these for the
-- files that are already here. Markdown rows do not change.
UPDATE vault_files SET projection_complete = FALSE WHERE lower(path) NOT LIKE '%.md';
