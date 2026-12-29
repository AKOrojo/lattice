import { useCallback, useRef, type RefObject } from "react";
import { restoreViewportAround } from "../../../src/canvas/viewport-restore";

/**
 * Adding a block (Add block below and the like) keeps the reader's place: the
 * block acted on stays where it was on screen for the next frames, as the
 * canvas's `lockMarkdownPreviewViewport` holds it.
 */
export function useViewportLock(viewportRef: RefObject<HTMLDivElement | null>) {
  const viewportLock = useRef({ lock: 0, anchor: "" });
  return useCallback((anchor: HTMLElement | null, anchorTop: number | null, revealed: HTMLElement | null) => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const scrollTop = viewport.scrollTop;
    const held = viewportLock.current;
    const lock = held.lock + 1;
    if (held.lock === 0) held.anchor = viewport.style.overflowAnchor;
    held.lock = lock;
    viewport.style.overflowAnchor = "none";
    const restore = () => {
      if (held.lock !== lock || !viewport.isConnected) return false;
      restoreViewportAround(viewport, scrollTop, anchor, anchorTop, revealed);
      return true;
    };
    restore();
    queueMicrotask(restore);
    window.requestAnimationFrame(() => {
      if (!restore()) return;
      window.requestAnimationFrame(() => {
        if (!restore()) return;
        held.lock = 0;
        viewport.style.overflowAnchor = held.anchor;
      });
    });
  }, [viewportRef]);
}
