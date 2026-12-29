//! Drafting in a `.tex` file's Visual page: the page keeps to the writing
//! point (`src/editor/latex/draft-gate.ts`), and the panel takes from it only
//! text put in there, through the same gate as the source's typing.

use editor::MultiBufferOffset;
use gpui::{Context, Entity, Focusable as _, Window};
use language::OffsetUtf16;
use lattice_editor::draft::page_insertion;
use serde_json::{Value, json};

use super::{EditorPanel, keys::Refused};
use crate::structured::{PageWrite, StructuredDocument};

impl EditorPanel {
    /// The keyboard back where the writer writes.
    pub(super) fn focus_writing(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if !self.focus_visual_page(window, cx) {
            window.focus(&self.editor.focus_handle(cx), cx);
        }
    }

    /// Tell the Visual page where a running draft writes. Deferred: views
    /// switch from paths that may be inside an update of `Lattice`, which
    /// holds the gate and cannot be read until that update ends.
    pub(in crate::editor_panel) fn forward_latex_draft(&mut self, cx: &mut Context<Self>) {
        let panel = cx.weak_entity();
        cx.defer(move |cx| {
            panel
                .update(cx, |panel, cx| panel.send_latex_draft(cx))
                .ok();
        });
    }

    fn send_latex_draft(&mut self, cx: &mut Context<Self>) {
        let Some(document) = self.latex_visual_document().cloned() else {
            return;
        };
        let draft = match self.draft_gate(cx) {
            Some(gate) => {
                let text = self.buffer.read(cx).snapshot();
                let rope = text.as_rope();
                let point = rope.offset_to_offset_utf16(gate.read(cx).point(cx));
                json!({ "point": point.0, "source": text.text() })
            }
            None => Value::Null,
        };
        document.update(cx, |document, cx| document.set_draft(draft, cx));
    }

    pub(super) fn clear_the_page_caret_line(&mut self, cx: &mut Context<Self>) {
        if let Some(document) = self
            .latex_visual_document()
            .filter(|_| self.shows_latex_visual(cx))
            .cloned()
        {
            document.update(cx, |document, cx| document.clear_draft_card(cx));
        }
    }

    pub(in crate::editor_panel) fn page_draft_refused(
        &mut self,
        kind: &str,
        cx: &mut Context<Self>,
    ) {
        let refused = match kind {
            "cut" => Refused::Cut,
            "undo" => Refused::Undo,
            _ => Refused::Delete,
        };
        self.say_refused(refused, cx);
    }

    pub(in crate::editor_panel) fn draft_page_composing(&self) -> bool {
        self.draft_session.page_composing
    }

    pub(in crate::editor_panel) fn set_page_draft_composing(&mut self, composing: bool) {
        self.draft_session.page_composing = composing;
    }

    /// A page's edit while drafting: only text put in at the writing point is
    /// taken, and the page gets the buffer's text back for anything else.
    pub(in crate::editor_panel) fn take_draft_page_edit(
        &mut self,
        document: &Entity<StructuredDocument>,
        base: &str,
        source: &str,
        claim: Option<&PageWrite>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let current = self.buffer.read(cx).text();
        let taken = claim.zip(self.draft_gate(cx)).and_then(|(claim, gate)| {
            let text = self.buffer.read(cx).snapshot();
            let point = text.offset_utf16_to_offset(OffsetUtf16(claim.at));
            // A base the buffer has moved past (a co-author typed meanwhile)
            // still says what was written, which goes in at the point as it is
            // now; a current one must also name that point.
            if base == current && point != gate.read(cx).point(cx) {
                return None;
            }
            let written = page_insertion(base, source, claim.at, &claim.replaced)?;
            Some((gate, written.to_owned(), claim.replaced.clone()))
        });
        let kept = taken.is_some_and(|(gate, written, replaced)| {
            gate.update(cx, |gate, cx| {
                gate.write_from_page(
                    &written,
                    &replaced,
                    window,
                    cx,
                    |editor, range, window, cx| {
                        let range = MultiBufferOffset(range.start)..MultiBufferOffset(range.end);
                        editor.transact(window, cx, |editor, _, cx| {
                            editor.edit([(range, written.as_str())], cx)
                        });
                    },
                )
            })
        });
        if !kept {
            let current = self.buffer.read(cx).text();
            document.update(cx, |document, cx| document.resend_source(current, cx));
//! Drafting in a Markdown file's visual page. The page locks itself
//! (`src/editor/markdown/engine/draft-lock.ts`); here it is told where the
//! writing point is, and what it sends is checked again by the gate.

use gpui::{Context, Entity, Focusable as _, Window};

use super::{State, keys::Refused};
use crate::editor_panel::{DocumentView, EditorPanel, views::is_html};
use crate::structured::{PageDraft, StructuredDocument};

impl EditorPanel {
    /// Whether this file's visual view is the Markdown page.
    pub(super) fn has_markdown_page(&self) -> bool {
        self.views.is_some() && !self.is_bib() && !is_html(&self.path)
    }

    /// Whether the writer's next words go into the Markdown page rather than
    /// the source editor.
    pub(super) fn drafts_in_page(&self) -> bool {
        self.markdown_document().is_some()
            && match self.document_view() {
                Some(DocumentView::Preview) => true,
                Some(DocumentView::Source) | None => false,
                Some(_) => self.draft_session.page_caret.is_some(),
            }
    }

    /// Put the keyboard back on the surface being written in.
    pub(super) fn focus_draft_surface(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let page = self
            .markdown_document()
            .filter(|_| self.drafts_in_page())
            .and_then(|document| document.read(cx).focus_handle(cx));
        let focus = page.unwrap_or_else(|| self.editor.focus_handle(cx));
        window.focus(&focus, cx);
    }

    /// The writing point in the file, in UTF-16 units, while a draft runs.
    pub(crate) fn draft_at(&self, cx: &gpui::App) -> Option<usize> {
        let point = self.draft_gate(cx)?.read(cx).point(cx);
        let text = self.buffer.read(cx).snapshot();
        Some(text.as_rope().offset_to_offset_utf16(point).0)
    }

    /// Start or end the page's lock with the draft's.
    pub(crate) fn show_page_draft(
        &mut self,
        document: &Entity<StructuredDocument>,
        cx: &mut Context<Self>,
    ) {
        let draft = self.draft_at(cx);
        let source = self.buffer.read(cx).text();
        let focus = self.drafts_in_page();
        document.update(cx, |document, cx| {
            document.set_draft(draft, source, focus, cx)
        });
    }

    /// The page's edit during a draft: the gate takes an addition at the
    /// writing point, and anything else gets the buffer's text back.
    pub(crate) fn take_drafted_page_edit(
        &mut self,
        document: &Entity<StructuredDocument>,
        base: &str,
        source: &str,
        at: Option<usize>,
        join: Option<bool>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let taken = self.draft_gate(cx).zip(at).is_some_and(|(gate, at)| {
            gate.update(cx, |gate, cx| {
                gate.page_edit(base, source, at, join.unwrap_or(false), window, cx)
            })
        });
        let at = self.draft_at(cx);
        let current = self.buffer.read(cx).text();
        document.update(cx, |document, cx| {
            document.draft_moved(at);
            // Refused, or written beside what came in meanwhile: the page takes the file.
            if !taken || current != source {
                document.resend_source(current, cx);
            }
        });
    }

    pub(crate) fn on_page_draft(
        &mut self,
        event: &PageDraft,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        match event {
            PageDraft::Refused(kind) => self.show_refusal(
                match kind.as_str() {
                    "cut" => Refused::Cut,
                    "undo" => Refused::Undo,
                    _ => Refused::Delete,
                },
                cx,
            ),
            PageDraft::Finished => self.page_finished(window, cx),
            // The page cannot write this file: the source stands in for it.
            PageDraft::Unavailable => {
                let view = self.document_view();
                let paged = self.drafts_in_page();
                let State::Running(running) = &mut self.draft_session.state else {
                    return;
                };
                if !paged {
                    return;
                }
                running.came_from = running.came_from.or(view);
                self.draft_session.source_only = true;
                self.set_document_view(DocumentView::Source, window, cx);
                window.focus(&self.editor.focus_handle(cx), cx);
            }
        }
    }
}
