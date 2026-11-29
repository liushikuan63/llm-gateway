//! Reject ambiguous repeated Retry-After fields without inventing a wait.
pub(super) fn single_value<'a>(
    mut values: impl Iterator<Item = Option<&'a str>>,
) -> Option<&'a str> {
    let first = values.next().flatten()?;
    if values.next().is_some() {
        return None;
    }
    Some(first)
}

pub(super) fn has_multiple<'a>(mut values: impl Iterator<Item = Option<&'a str>>) -> bool {
    let _ = values.next();
    values.next().is_some()
}

pub(super) fn mark_unresolved(existing: bool, ambiguous: bool) -> bool {
    existing || ambiguous
}

#[cfg(test)]
mod tests {
    use super::{has_multiple, mark_unresolved, single_value};

    #[test]
    fn absent_or_unreadable_is_unknown() {
        assert_eq!(single_value([].into_iter()), None);
        assert_eq!(single_value([None].into_iter()), None);
    }

    #[test]
    fn one_valid_value_is_preserved_including_http_date() {
        assert_eq!(single_value([Some("60")].into_iter()), Some("60"));
        let date = "Wed, 21 Oct 2015 07:28:00 GMT";
        assert_eq!(single_value([Some(date)].into_iter()), Some(date));
    }

    #[test]
    fn duplicate_values_are_unknown_even_when_identical_or_one_unreadable() {
        for values in [
            [Some("1"), Some("600")],
            [Some("600"), Some("1")],
            [Some("1"), Some("1")],
            [Some("1"), None],
            [None, Some("1")],
        ] {
            assert_eq!(single_value(values.into_iter()), None);
        }
    }

    #[test]
    fn successful_multistage_response_with_duplicate_fields_must_stop() {
        assert!(has_multiple([Some("0"), Some("120")].into_iter()));
        assert!(!has_multiple([Some("0")].into_iter()));
        assert!(!has_multiple([].into_iter()));
    }

    #[test]
    fn ambiguous_fields_keep_reported_quota_controls_unresolved() {
        assert!(mark_unresolved(false, true));
        assert!(mark_unresolved(true, false));
        assert!(!mark_unresolved(false, false));
    }
}
