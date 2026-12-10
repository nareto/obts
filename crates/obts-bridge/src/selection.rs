//! The exact text a reference's `lines=` selection names.
//!
//! A reference line number counts the text that reference indexes: body lines for
//! Markdown, because Obsidian's editor hides the frontmatter, and every line of a
//! Bases file or of a canvas node's `text`. Columns count Unicode code points,
//! 1-based and inclusive at both ends, so a selection is the characters a client
//! saw rather than a byte or UTF-16 offset. Ranges are clamped to the text they
//! are applied to and report that they were, because a reference ages.

use std::borrow::Cow;

use crate::new_note::NewNoteFileType;
use crate::reference::LineRange;

/// The text a reference's line numbers index into.
///
/// This is the one place that decides where a reference's line 1 starts, so the
/// counting can change here alone.
pub fn reference_text<'a>(content: &'a str, file_type: NewNoteFileType) -> Cow<'a, str> {
    if file_type.is_markdown() {
        Cow::Owned(crate::markdown::parse_frontmatter(content).1)
    } else {
        Cow::Borrowed(content)
    }
}

/// The selected text, with the range it actually covered after clamping.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TextSlice {
    pub start: usize,
    pub end: usize,
    pub start_column: Option<usize>,
    pub end_column: Option<usize>,
    pub text: String,
    pub truncated: bool,
}

/// Slices `text` by `range`: whole lines, or code points from `start_column` on
/// `start` through `end_column` on `end`, newlines between included. A column
/// past the end of its line clamps to the line's end and a line past the end of
/// the text clamps to its last line; either sets `truncated`.
pub fn slice(text: &str, range: LineRange) -> TextSlice {
    let lines = text.lines().collect::<Vec<_>>();
    let total = lines.len();
    if total == 0 {
        return TextSlice {
            start: range.start,
            end: range.start,
            start_column: range.start_column,
            end_column: range.end_column,
            text: String::new(),
            truncated: false,
        };
    }
    let start = range.start.min(total);
    let end = range.end.min(total).max(start);
    let Some((start_column, end_column)) = range.columns() else {
        return TextSlice {
            start,
            end,
            start_column: None,
            end_column: None,
            text: lines[start - 1..end].join("\n"),
            truncated: start != range.start || end != range.end,
        };
    };

    let first = lines[start - 1];
    let last = lines[end - 1];
    let first_length = first.chars().count();
    let last_length = last.chars().count();
    // A start past the line clamps to the position after its last character, so
    // it selects nothing from that line instead of its last character; an end
    // past the line clamps to its last character. An empty line has one
    // addressable position, column 1, and selects no text.
    let from = start_column.min(first_length + 1);
    let through = end_column.min(last_length).max(1);
    let text = if start == end {
        first
            .chars()
            .skip(from - 1)
            .take(through.saturating_sub(from - 1))
            .collect::<String>()
    } else {
        let mut selected = Vec::with_capacity(end - start + 1);
        selected.push(first.chars().skip(from - 1).collect::<String>());
        selected.extend(lines[start..end - 1].iter().map(|line| (*line).to_string()));
        selected.push(last.chars().take(through).collect::<String>());
        selected.join("\n")
    };
    TextSlice {
        start,
        end,
        start_column: Some(from),
        end_column: Some(through),
        text,
        truncated: start != range.start
            || end != range.end
            || from != start_column
            || through != end_column,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn slice_lines(text: &str, start: usize, end: usize) -> TextSlice {
        slice(text, LineRange::lines(start, end))
    }

    fn slice_characters(
        text: &str,
        start: usize,
        start_column: usize,
        end: usize,
        end_column: usize,
    ) -> TextSlice {
        slice(
            text,
            LineRange::characters(start, start_column, end, end_column),
        )
    }

    #[test]
    fn a_note_indexes_the_body_lines_the_editor_shows() {
        let note = "---\nuid: 01JF8Z3T9K4Q7X2V6MB1NC5RTA\n---\n# Plan\nsecond line\n";
        let body = reference_text(note, NewNoteFileType::Md);
        assert_eq!(body.as_ref(), "# Plan\nsecond line\n");
        assert_eq!(slice_lines(&body, 1, 1).text, "# Plan");

        let base = "views:\n  - type: table\n";
        assert_eq!(
            reference_text(base, NewNoteFileType::Base).as_ref(),
            base,
            "a Bases file has no frontmatter to skip"
        );
    }

    #[test]
    fn whole_lines_keep_todays_slicing_and_clamping() {
        let text = "# Plan\n\nline two\nline three";
        assert_eq!(slice_lines(text, 1, 1).text, "# Plan");
        assert_eq!(slice_lines(text, 2, 4).text, "\nline two\nline three");
        assert_eq!(slice_lines(text, 2, 2).text, "");
        let clamped = slice_lines(text, 3, 99);
        assert_eq!((clamped.start, clamped.end), (3, 4));
        assert_eq!(clamped.text, "line two\nline three");
        assert!(clamped.truncated);
        assert!(!slice_lines(text, 1, 2).truncated);
        assert_eq!(slice_lines("", 1, 4).text, "");
    }

    #[test]
    fn a_character_range_is_exactly_the_selected_characters() {
        let text = "first line\nsecond line here\nthird";
        assert_eq!(slice_characters(text, 2, 1, 2, 6).text, "second");
        // `12:5-12:5` is the one character at column 5.
        assert_eq!(slice_characters(text, 3, 1, 3, 1).text, "t");
        // A multi-line range keeps the newline between its ends.
        assert_eq!(slice_characters(text, 1, 3, 2, 6).text, "rst line\nsecond");
        assert_eq!(
            slice_characters(text, 2, 13, 3, 3).text,
            "here\nthi",
            "a range that starts on the last character of a line"
        );
        assert_eq!(slice_characters(text, 2, 1, 2, 15).text, "second line her");
    }

    #[test]
    fn columns_count_code_points_not_bytes_or_utf16_units() {
        // "é" is one code point, two UTF-8 bytes and one UTF-16 unit; "😀" is one
        // code point, four bytes and two UTF-16 units.
        let text = "héllo 😀 wörld";
        assert_eq!(slice_characters(text, 1, 1, 1, 1).text, "h");
        assert_eq!(slice_characters(text, 1, 2, 1, 2).text, "é");
        assert_eq!(slice_characters(text, 1, 7, 1, 7).text, "😀");
        assert_eq!(slice_characters(text, 1, 8, 1, 9).text, " w");
        assert_eq!(slice_characters(text, 1, 1, 1, 37).text, text);
        assert!(slice_characters(text, 1, 1, 1, 37).truncated);
    }

    #[test]
    fn a_column_past_the_end_of_its_line_clamps_and_says_so() {
        let text = "short\nnext line";
        let clamped = slice_characters(text, 1, 3, 1, 99);
        assert_eq!(clamped.text, "ort");
        assert_eq!(
            (clamped.start_column, clamped.end_column),
            (Some(3), Some(5))
        );
        assert!(clamped.truncated);

        // A start past the line selects nothing from it rather than its last
        // character, and the range still reaches the line it names.
        let past = slice_characters(text, 1, 99, 2, 4);
        assert_eq!(past.text, "\nnext");
        assert_eq!(past.start_column, Some(6));
        assert!(past.truncated);

        // Empty lines have one addressable position and contribute no text.
        let blank = slice_characters("a\n\nb", 2, 1, 2, 4);
        assert_eq!(blank.text, "");
        assert!(blank.truncated);

        let clamped_line = slice_characters(text, 5, 1, 9, 2);
        assert_eq!((clamped_line.start, clamped_line.end), (2, 2));
        assert_eq!(clamped_line.text, "ne");
        assert!(clamped_line.truncated);
    }
}
