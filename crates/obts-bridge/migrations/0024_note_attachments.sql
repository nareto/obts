-- Attachment index: which projected file displays which attachment target.
--
-- Image policy needs the reverse direction the `links` index cannot answer: an
-- image is unreadable when a note or canvas the caller cannot read shows it.
-- `links` stores unresolved wikilink targets and never sees `![](x.png)`, so
-- embed targets get their own derived rows, normalized the way Obsidian writes
-- them ('\' as separator, no leading './' or '/').
CREATE TABLE note_attachments (
    source_id TEXT NOT NULL,
    target    TEXT NOT NULL,
    PRIMARY KEY (source_id, target)
);
CREATE INDEX idx_note_attachments_target ON note_attachments (lower(target));
-- Row counts are part of the projection completion manifest.
UPDATE vault_files SET projection_complete = FALSE;
