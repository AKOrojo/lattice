//! Timed drafting in the page: what the owner tells it and keeps for it.

use gpui::Context;
use serde_json::{Value, json};

use crate::structured::StructuredDocument;

/// What a drafted page says beside its edits.
#[derive(Clone, Debug, PartialEq)]
pub enum PageDraft {
    /// A delete, cut or undo it did not take.
    Refused(String),
    /// It cannot write this file at all.
    Unavailable,
    /// It has written everything it held, as the draft's end asked.
    Finished,
}

#[derive(Default)]
pub(super) struct DraftState {
    /// The writing point in the source, in UTF-16 units.
    at: Option<usize>,
    composing: bool,
}

impl DraftState {
    pub(super) fn fill(&self, payload: &mut Value) {
        if let Some(at) = self.at {
            payload["draftAt"] = json!(at);
        }
    }
}

impl StructuredDocument {
    /// Lock the page at `at`, or unlock it with `None`. `focus` when the
    /// writer is in the page.
    pub fn set_page_draft(
        &mut self,
        at: Option<usize>,
        source: String,
        focus: bool,
        cx: &mut Context<Self>,
    ) {
        let Some(session) = &mut self.markdown else {
            return;
        };
        session.draft = DraftState {
            at,
            composing: false,
        };
        self.source = source.clone();
        self.post(
            "md:draft",
            json!({ "at": at, "source": source, "focus": focus }),
            cx,
        );
    }

    /// Ask the page for what it has not written yet; it answers `Finished`.
    pub fn finish_page_draft(&mut self, cx: &mut Context<Self>) {
        self.post("md:draft-finish", json!({}), cx);
    }

    /// Keep the caret's line above the start card.
    pub fn show_page_draft_card(&mut self, cx: &mut Context<Self>) {
        self.post("md:draft-card", json!({}), cx);
    }

    /// The writing point for the next text the page is sent.
    pub fn draft_moved(&mut self, at: Option<usize>) {
        if let Some(session) = &mut self.markdown {
            session.draft.at = at;
        }
    }

    pub fn composing_in_page(&self) -> bool {
        self.markdown
            .as_ref()
            .is_some_and(|session| session.draft.composing)
    }

    pub(super) fn page_composes(&mut self, payload: &Value) {
        if let Some(session) = &mut self.markdown {
            session.draft.composing =
                payload.get("composing").and_then(Value::as_bool) == Some(true);
        }
    }

    pub(in crate::structured) fn post_source(&mut self, source: String, cx: &mut Context<Self>) {
        let mut payload = json!({ "source": source });
        if let Some(session) = &self.markdown {
            session.draft.fill(&mut payload);
        }
        self.post("doc:source", payload, cx);
    }
}
