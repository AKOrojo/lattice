//! Whether a visual page's edit only adds at the writing point. The page holds
//! the same rule; this is the check the buffer trusts. No dependencies, so
//! `rustc --test` runs its tests on their own.

use std::ops::Range;

/// The byte of `text` at its UTF-16 offset `at`, if a character starts there.
pub fn byte_at(text: &str, at: usize) -> Option<usize> {
    let mut units = 0;
    for (byte, c) in text.char_indices() {
        if units >= at {
            return (units == at).then_some(byte);
        }
        units += c.len_utf16();
    }
    (units == at).then_some(text.len())
}

/// What `next` puts into `base`: the bytes of `base` it replaces and the new
/// text, or `None` when it changes anything but an addition at byte `point`.
/// The one replacement taken is macOS's: a held key swaps the letter just
/// written, `last`, for an accented one.
pub fn page_insertion<'a>(
    base: &str,
    next: &'a str,
    point: usize,
    last: Option<char>,
) -> Option<(Range<usize>, &'a str)> {
    let replacing = |start: usize| {
        let (head, tail) = (base.get(..start)?, base.get(point..)?);
        let text = next.strip_prefix(head)?.strip_suffix(tail)?;
        Some((start..point, text))
    };
    if let Some(added) = replacing(point) {
        return Some(added);
    }
    let last = last.filter(|last| last.is_alphabetic())?;
    let start = point.checked_sub(last.len_utf8())?;
    if !base.get(start..point)?.starts_with(last) {
        return None;
    }
    replacing(start).filter(|(_, text)| {
        let mut chars = text.chars();
        chars.next().is_some_and(char::is_alphabetic) && chars.next().is_none()
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Every text up to `length` characters of `alphabet`.
    fn texts(alphabet: &[char], length: usize) -> Vec<String> {
        let mut all = vec![String::new()];
        let mut grown = all.clone();
        for _ in 0..length {
            grown = grown
                .iter()
                .flat_map(|text| alphabet.iter().map(move |c| format!("{text}{c}")))
                .collect();
            all.extend(grown.iter().cloned());
        }
        all
    }

    #[test]
    fn a_utf16_offset_names_a_byte_only_between_characters() {
        // One, two, three and four bytes; the last is two UTF-16 units.
        let text = "aé中😀";
        let found: Vec<_> = (0..7).map(|at| byte_at(text, at)).collect();
        assert_eq!(
            found,
            [Some(0), Some(1), Some(3), Some(6), None, Some(10), None]
        );
    }

    // Timed drafting rule 1: a page edit is applied only if it adds at the
    // writing point, or swaps the letter just written for another.
    #[test]
    fn every_small_edit_is_an_addition_at_the_point_or_refused() {
        // A letter, one of two bytes, one of three, and a line break.
        let alphabet = ['a', 'é', '中', '\n'];
        for base in texts(&alphabet, 3) {
            let points = base.char_indices().map(|(at, _)| at).chain([base.len()]);
            for point in points {
                let (head, tail) = base.split_at(point);
                let last = head.chars().last();
                for next in texts(&alphabet, 4) {
                    // Worked out by characters: what stays before and after.
                    let chars: Vec<char> = next.chars().collect();
                    let split = |from: usize, to: usize| {
                        (
                            chars[..from].iter().collect::<String>(),
                            chars[to..].iter().collect::<String>(),
                        )
                    };
                    let count = tail.chars().count();
                    let kept = head.chars().count();
                    let added = chars.len() >= kept + count
                        && split(kept, chars.len() - count) == (head.into(), tail.into());
                    let swapped = last.is_some_and(char::is_alphabetic)
                        && chars.len() == kept + count
                        && chars[kept - 1].is_alphabetic()
                        && split(kept - 1, kept)
                            == (head.chars().take(kept - 1).collect(), tail.into());
                    let taken = page_insertion(&base, &next, point, last);
                    assert_eq!(
                        taken.is_some(),
                        added || swapped,
                        "{base:?} at {point} -> {next:?}"
                    );
                    if let Some((replaced, text)) = taken {
                        let mut applied = base.clone();
                        applied.replace_range(replaced, text);
                        assert_eq!(applied, next);
                    }
                }
            }
        }
    }
}
