-- An image embed that climbs out of its note's folder (`![](../Shared/x.png)`)
-- now has a row in `note_attachments`. It had none, so an image shown that way
-- by an unreadable note was not hidden. A body is not retained here, so only a
-- new projection can add the rows.
UPDATE vault_files SET projection_complete = FALSE;
