-- Inline tags now follow Obsidian's character rules: a tag needs at least one
-- character that is not a number, letters are Unicode, and a `#` inside code or
-- raw HTML opens no tag. A `tags` row does not record whether the tag came from
-- the body or the frontmatter, so an existing projection cannot be filtered in
-- place: every file is projected again and its tag set is replaced.
UPDATE vault_files SET projection_complete = FALSE;
