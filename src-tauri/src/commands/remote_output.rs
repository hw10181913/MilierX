//! In-memory terminal output. Cursors are opaque output revisions, starting at 1.
//! No input, authentication fields or output files are stored here.
use std::collections::VecDeque;

pub const OUTPUT_CAPACITY: usize = 64 * 1024;
pub const MAX_SNAPSHOT_CHARS: usize = 64 * 1024;

#[derive(Default, Clone)]
pub struct OutputBuffer {
    chunks: VecDeque<(u64, Vec<u8>)>,
    bytes: usize,
    cursor: u64,
    discarded_through: u64,
    pending_utf8: Vec<u8>,
}

pub struct OutputSnapshot {
    pub text: String,
    pub cursor: u64,
    pub truncated: bool,
}

impl OutputBuffer {
    pub fn cursor(&self) -> u64 {
        self.cursor
    }

    pub fn push(&mut self, data: &[u8]) {
        if data.is_empty() {
            return;
        }
        let mut data = [self.pending_utf8.as_slice(), data].concat();
        self.pending_utf8.clear();
        // Do not advance a cursor past half a UTF-8 character. Terminal reads
        // may split Chinese text or emoji between arbitrary pipe/SSH packets.
        let mut offset = 0;
        loop {
            match std::str::from_utf8(&data[offset..]) {
                Ok(_) => break,
                Err(error) => match error.error_len() {
                    Some(length) => offset += error.valid_up_to() + length,
                    None => {
                        self.pending_utf8 = data.split_off(offset + error.valid_up_to());
                        break;
                    }
                },
            }
        }
        if data.is_empty() {
            return;
        }
        self.cursor = self.cursor.saturating_add(1);
        let len = data.len();
        self.chunks.push_back((self.cursor, data));
        self.bytes += len;
        while self.bytes > OUTPUT_CAPACITY {
            let excess = self.bytes - OUTPUT_CAPACITY;
            let Some((seq, front)) = self.chunks.front_mut() else { break };
            self.discarded_through = *seq;
            if excess < front.len() {
                front.drain(..excess);
                self.bytes -= excess;
            } else {
                self.bytes -= front.len();
                self.chunks.pop_front();
            }
        }
    }

    pub fn snapshot(&self, after: Option<u64>, max_chars: Option<usize>) -> OutputSnapshot {
        let after = after.unwrap_or(0);
        let bytes: Vec<u8> =
            self.chunks.iter().filter(|(seq, _)| *seq > after).flat_map(|(_, data)| data.iter().copied()).collect();
        let text = String::from_utf8_lossy(&bytes);
        let max_chars = max_chars.unwrap_or(16 * 1024).clamp(1, MAX_SNAPSHOT_CHARS);
        let count = text.chars().count();
        let truncated = self.discarded_through > after || count > max_chars;
        let text = if count > max_chars { text.chars().skip(count - max_chars).collect() } else { text.into_owned() };
        OutputSnapshot { text, cursor: self.cursor, truncated }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn cursor_reads_only_output_after_a_previous_snapshot() {
        let mut output = OutputBuffer::default();
        assert_eq!(output.snapshot(None, None).cursor, 0);
        output.push(b"first");
        let first = output.snapshot(Some(0), None);
        assert_eq!(first.text, "first");
        output.push(b"second");
        let next = output.snapshot(Some(first.cursor), None);
        assert_eq!(next.text, "second");
        assert!(!next.truncated);
        assert!(output.snapshot(Some(next.cursor), None).text.is_empty());
    }
    #[test]
    fn bounded_buffer_reports_dropped_output_and_keeps_the_tail() {
        let mut output = OutputBuffer::default();
        output.push(&vec![b'a'; OUTPUT_CAPACITY + 12]);
        output.push(b"tail");
        let snapshot = output.snapshot(None, Some(OUTPUT_CAPACITY));
        assert_eq!(snapshot.text.len(), OUTPUT_CAPACITY);
        assert!(snapshot.text.ends_with("tail"));
        assert!(snapshot.truncated);
        assert_eq!(output.bytes, OUTPUT_CAPACITY);
    }
    #[test]
    fn unicode_split_between_chunks_and_character_budget_are_preserved() {
        let mut output = OutputBuffer::default();
        let text = "前缀中文🙂".as_bytes();
        output.push(&text[..7]);
        let first = output.snapshot(None, None);
        assert_eq!(first.text, "前缀");
        output.push(&text[7..]);
        assert_eq!(output.snapshot(Some(first.cursor), None).text, "中文🙂");
        assert_eq!(output.snapshot(None, None).text, "前缀中文🙂");
        let snapshot = output.snapshot(None, Some(3));
        assert_eq!(snapshot.text, "中文🙂");
        assert!(snapshot.truncated);
    }
    #[test]
    fn a_grant_cursor_excludes_output_that_precedes_the_grant() {
        let mut output = OutputBuffer::default();
        output.push(b"private login output");
        let grant = output.cursor();
        output.push(b"shared output");
        assert_eq!(output.snapshot(Some(grant), None).text, "shared output");
    }
}
