// Corner-dwell auto page-turn during text selection (#1354 pattern from Readest).
// The selection handle must rest in a screen corner for AUTO_TURN_DWELL_MS before
// the page turns, so merely passing the corner mid-drag does not flip the page.
// The corners are intentionally NOT mirrored in RTL mode: the user should be able to
// rely on the same top-left / bottom-right corners for cross-page selection regardless
// of the page-turn direction.
//
// When a page's last line ends well above the screen corner (e.g. a short final
// paragraph whose next paragraph starts on the next page), the corner is out of
// reach from the selection endpoint. In that case, once the selection focus sits
// at the last selectable character of the visible page, continuing to drag past
// it turns the page. Layout-agnostic: the endpoint is detected by checking that
// the adjacent character in document order is outside the viewport.

import {
  convertStyleNum,
  getLogicalHorizontalScroll,
  getMaxHorizontalScroll,
} from "./layoutUtil";

const AUTO_TURN_DWELL_MS = 500;
// Fixed pixel radius around each corner for auto-turn detection.
// Kept tight so normal selections ending in the lower-right of the page do not auto-turn.
const AUTO_TURN_CORNER_RADIUS = 50;
// Overscroll distance/delay after the selection has reached the page's last
// selectable character before turning, so a fast drag that merely lands on the
// last character does not flip the page.
const OVERSCROLL_DISTANCE = 28;
const OVERSCROLL_DELAY_MS = 120;

type Corner = "br" | "tl";

const cornerOf = (
  x: number,
  y: number,
  w: number,
  h: number
): Corner | null => {
  if (w <= 0 || h <= 0) return null;
  const rx = AUTO_TURN_CORNER_RADIUS;
  const ry = AUTO_TURN_CORNER_RADIUS;
  const inEllipse = (dx: number, dy: number) =>
    (dx / rx) ** 2 + (dy / ry) ** 2 <= 1;
  if (inEllipse(w - x, h - y)) return "br";
  if (inEllipse(x, y)) return "tl";
  return null;
};

// Map a viewport point to a corner zone, if any. Ignore off-screen caret positions
// (e.g. focus jumping into the next column while dragging at the corner).
const cornerAt = (
  x: number,
  y: number,
  w: number,
  h: number
): Corner | null => {
  if (w <= 0 || h <= 0) return null;
  if (x < 0 || x > w || y < 0 || y > h) return null;
  return cornerOf(x, y, w, h);
};

const focusCaretPos = (
  doc: Document,
  sel: Selection
): { x: number; y: number } | null => {
  const focusNode = sel.focusNode;
  if (!focusNode) return null;
  let rect: DOMRect;
  try {
    const range = doc.createRange();
    const offset =
      focusNode.nodeType === Node.TEXT_NODE
        ? Math.min(sel.focusOffset, (focusNode.textContent ?? "").length)
        : sel.focusOffset;
    range.setStart(focusNode, offset);
    range.collapse(true);
    rect = range.getBoundingClientRect();
  } catch {
    return null;
  }
  if (
    rect.width === 0 &&
    rect.height === 0 &&
    rect.left === 0 &&
    rect.top === 0
  ) {
    return null;
  }
  return {
    x: (rect.left + rect.right) / 2,
    y: (rect.top + rect.bottom) / 2,
  };
};

// Return the first non-whitespace glyph after the selection focus (forward) or
// before it (backward) in document order. Hidden nodes are skipped.
const findAdjacentGlyph = (
  doc: Document,
  sel: Selection,
  forward: boolean
): { node: Text; rect: DOMRect } | null => {
  const focusNode = sel.focusNode;
  if (!focusNode || focusNode.nodeType !== Node.TEXT_NODE || !doc.body) {
    return null;
  }
  const textNode = focusNode as Text;

  const rectAt = (node: Text, index: number): DOMRect | null => {
    try {
      const range = doc.createRange();
      range.setStart(node, index);
      range.setEnd(node, index + 1);
      const rect = range.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0 ? rect : null;
    } catch {
      return null;
    }
  };

  const scanNode = (node: Text): { node: Text; rect: DOMRect } | null => {
    const value = node.textContent ?? "";
    if (forward) {
      const start =
        node === textNode ? Math.min(sel.focusOffset, value.length) : 0;
      const match = /\S/.exec(value.slice(start));
      if (!match) return null;
      const rect = rectAt(node, start + match.index);
      return rect ? { node, rect } : null;
    }
    const end =
      node === textNode ? Math.min(sel.focusOffset, value.length) : value.length;
    const prefix = value.slice(0, end).replace(/\s+$/, "");
    if (!prefix) return null;
    const rect = rectAt(node, prefix.length - 1);
    return rect ? { node, rect } : null;
  };

  let glyph = scanNode(textNode);
  if (glyph) return glyph;

  const walker = doc.createTreeWalker(doc.body, 4);
  walker.currentNode = textNode;
  while (true) {
    const next = forward ? walker.nextNode() : walker.previousNode();
    if (!next) return null;
    glyph = scanNode(next as Text);
    if (glyph) return glyph;
  }
};

// Nearest block-level container (usually the paragraph element) for a glyph.
const getParagraphBlock = (doc: Document, node: Node): Element | null => {
  let el: Element | null =
    node.nodeType === Node.ELEMENT_NODE
      ? (node as Element)
      : node.parentElement;
  const view = doc.defaultView;
  while (el && el !== doc.body && el !== doc.documentElement) {
    const display =
      view && typeof view.getComputedStyle === "function"
        ? view.getComputedStyle(el).display
        : "";
    if (display && !display.startsWith("inline")) return el;
    el = el.parentElement;
  }
  return doc.body;
};

const isRectInViewport = (rect: DOMRect, w: number, h: number): boolean =>
  rect.right > 0 && rect.left < w && rect.bottom > 0 && rect.top < h;

export const isValidSelection = (sel: Selection | null): sel is Selection =>
  !!(sel && sel.toString().trim().length > 0 && sel.rangeCount > 0);

export interface SelectionAutoTurnOptions {
  element: HTMLElement;
  iframe: HTMLIFrameElement;
  doc: Document;
  render: any;
  readerMode: string;
  format: string;
  enableScrollPin?: boolean;
}

export interface SelectionAutoTurn {
  onSelectStart: () => void;
  onSelectionChange: () => void;
  onTouchMove: (clientX: number, clientY: number) => void;
  onSelectionCleared: () => void;
  cancelAutoTurn: () => void;
  applyScrollPin: () => void;
  hasActiveSelection: () => boolean;
}

export const createSelectionAutoTurn = (
  options: SelectionAutoTurnOptions
): SelectionAutoTurn | null => {
  const {
    iframe,
    doc,
    render,
    readerMode,
    format,
    enableScrollPin = false,
  } = options;

  if (readerMode === "scroll" || format === "PDF") {
    return null;
  }

  let autoTurnTimer: ReturnType<typeof setTimeout> | null = null;
  let engagedCorner: Corner | null = null;
  let isAutoTurning = false;
  let pinnedScrollLeft: number | null = null;
  let pinnedScrollTop: number | null = null;
  let pointerPos: { x: number; y: number } | null = null;
  let isTextSelected = false;
  let outerTouchCleanup: (() => void) | null = null;
  let selectionBoundaryDir: Corner | null = null;
  let overscroll: {
    dir: Corner;
    base: { x: number; y: number };
    startedAt: number;
  } | null = null;
  let lastAnchorNode: Node | null = null;
  let lastAnchorOffset = -1;
  let lastFocusNode: Node | null = null;
  let lastFocusOffset = -1;
  // After an auto-turn, ignore caret-based corner signals until selection ends.
  // Otherwise the selection focus/end rect on the new page can immediately
  // trigger a turn in the opposite direction.
  let pointerOnlyUntilClear = false;

  const viewportSize = (): { w: number; h: number } => {
    const w =
      doc.documentElement.clientWidth ||
      doc.body.clientWidth ||
      iframe.clientWidth;
    const h =
      doc.documentElement.clientHeight ||
      doc.body.clientHeight ||
      iframe.clientHeight;
    return { w, h };
  };

  const toIframeCoords = (clientX: number, clientY: number) => {
    const iframeRect = iframe.getBoundingClientRect();
    return {
      x: clientX - iframeRect.left,
      y: clientY - iframeRect.top,
    };
  };

  const pointerCornerNow = (): Corner | null => {
    const p = pointerPos;
    if (!p) return null;
    const { w, h } = viewportSize();
    return cornerAt(p.x, p.y, w, h);
  };

  const caretCornerNow = (): Corner | null => {
    const sel = doc.getSelection();
    if (!sel || !isValidSelection(sel)) return null;
    const pos = focusCaretPos(doc, sel);
    if (!pos) return null;
    const { w, h } = viewportSize();
    return cornerAt(pos.x, pos.y, w, h);
  };

  const activeCornerNow = (): Corner | null => {
    const pointerCorner = pointerCornerNow();
    if (pointerCorner) return pointerCorner;
    if (pointerOnlyUntilClear) return null;
    return caretCornerNow();
  };

  const inCorner = (c: Corner): boolean => activeCornerNow() === c;

  const cancelAutoTurn = () => {
    engagedCorner = null;
    if (autoTurnTimer) {
      clearTimeout(autoTurnTimer);
      autoTurnTimer = null;
    }
  };

  const performTurn = (corner: Corner) => {
    if (isAutoTurning) return;
    isAutoTurning = true;
    overscroll = null;
    selectionBoundaryDir = null;
    if (autoTurnTimer) {
      clearTimeout(autoTurnTimer);
      autoTurnTimer = null;
    }
    // br to continue selecting forward (next page), tl to go back (prev page)
    const turning = corner === "br" ? render.next() : render.prev();
    Promise.resolve(turning).finally(() => {
      pinnedScrollLeft = doc.body.scrollLeft;
      pinnedScrollTop = doc.body.scrollTop;
      isAutoTurning = false;
      engagedCorner = corner;
      pointerOnlyUntilClear = true;
      // The selection endpoint is still on the old page until the next native
      // selection update; force a fresh boundary check on the new page.
      selectionBoundaryDir = null;
      overscroll = null;
      lastAnchorNode = null;
      lastAnchorOffset = -1;
      lastFocusNode = null;
      lastFocusOffset = -1;
    });
  };

  const armDwell = (corner: Corner) => {
    if (autoTurnTimer) return;
    autoTurnTimer = setTimeout(() => {
      autoTurnTimer = null;
      const sel = doc.getSelection();
      if (
        isAutoTurning ||
        !sel ||
        !isValidSelection(sel) ||
        !inCorner(corner)
      ) {
        return;
      }
      performTurn(corner);
    }, AUTO_TURN_DWELL_MS);
  };

  const noteCorner = (corner: Corner | null) => {
    if (isAutoTurning) return;
    if (corner) {
      if (engagedCorner !== corner) {
        engagedCorner = corner;
        armDwell(corner);
      }
    } else if (engagedCorner && !inCorner(engagedCorner)) {
      engagedCorner = null;
      if (autoTurnTimer) {
        clearTimeout(autoTurnTimer);
        autoTurnTimer = null;
      }
    }
  };

  const hasPageInDirection = (dir: Corner): boolean => {
    const body = doc.body;
    if (!body) return false;
    if (typeof render.isVertical === "function" && render.isVertical()) {
      const top = convertStyleNum(body.scrollTop);
      if (dir === "br") {
        return Math.abs(body.scrollHeight - top - body.clientHeight) >= 50;
      }
      return Math.abs(top) > 1;
    }
    const max = getMaxHorizontalScroll(body);
    const logical = getLogicalHorizontalScroll(body);
    if (dir === "br") {
      return max - logical >= 50;
    }
    return logical > 1;
  };

  const spansPageBreakWithNext = (
    prevGlyph: { node: Text; rect: DOMRect },
    nextGlyph: { node: Text; rect: DOMRect }
  ): boolean =>
    getParagraphBlock(doc, prevGlyph.node) ===
    getParagraphBlock(doc, nextGlyph.node);

  const computeBoundaryDir = (sel: Selection): Corner | null => {
    const { w, h } = viewportSize();
    const nextGlyph = findAdjacentGlyph(doc, sel, true);
    if (
      nextGlyph &&
      !isRectInViewport(nextGlyph.rect, w, h) &&
      hasPageInDirection("br")
    ) {
      // Only turn the page when the current paragraph actually continues onto
      // the next page; a paragraph that ends at the page edge must not turn.
      const prevGlyph = findAdjacentGlyph(doc, sel, false);
      if (prevGlyph && spansPageBreakWithNext(prevGlyph, nextGlyph)) {
        return "br";
      }
    }
    const prevGlyph = findAdjacentGlyph(doc, sel, false);
    if (
      prevGlyph &&
      !isRectInViewport(prevGlyph.rect, w, h) &&
      hasPageInDirection("tl")
    ) {
      return "tl";
    }
    return null;
  };

  const checkOverscroll = () => {
    if (isAutoTurning || !pointerPos) return;
    const sel = doc.getSelection();
    if (!sel || !isValidSelection(sel)) {
      overscroll = null;
      return;
    }
    if (!selectionBoundaryDir) return;
    if (!overscroll || overscroll.dir !== selectionBoundaryDir) {
      overscroll = {
        dir: selectionBoundaryDir,
        base: { x: pointerPos.x, y: pointerPos.y },
        startedAt: Date.now(),
      };
      return;
    }
    const dx = pointerPos.x - overscroll.base.x;
    const dy = pointerPos.y - overscroll.base.y;
    const forward =
      overscroll.dir === "br" ? dx > 0 || dy > 0 : dx < 0 || dy < 0;
    if (!forward) return;
    if (Math.sqrt(dx * dx + dy * dy) < OVERSCROLL_DISTANCE) return;
    if (Date.now() - overscroll.startedAt < OVERSCROLL_DELAY_MS) return;
    performTurn(overscroll.dir);
  };

  const updatePointer = (clientX: number, clientY: number) => {
    pointerPos = { x: clientX, y: clientY };
    noteCorner(pointerCornerNow());
    checkOverscroll();
  };

  const detachOuterTouch = () => {
    outerTouchCleanup?.();
    outerTouchCleanup = null;
  };

  const attachOuterTouch = () => {
    detachOuterTouch();
    const parentWin = iframe.ownerDocument?.defaultView;
    const iframeWin = doc.defaultView;
    if (!parentWin && !iframeWin) return;

    const onIframeTouch = (event: TouchEvent) => {
      if (!isTextSelected) return;
      const touch = event.touches[0];
      if (!touch) return;
      updatePointer(touch.clientX, touch.clientY);
    };

    const onOuterTouch = (event: TouchEvent) => {
      if (!isTextSelected) return;
      const touch = event.touches[0];
      if (!touch) return;
      const coords = toIframeCoords(touch.clientX, touch.clientY);
      updatePointer(coords.x, coords.y);
    };

    const onPointer = (event: PointerEvent) => {
      if (!isTextSelected) return;
      const coords =
        event.view === iframeWin
          ? { x: event.clientX, y: event.clientY }
          : toIframeCoords(event.clientX, event.clientY);
      updatePointer(coords.x, coords.y);
    };

    // A new touch/drag should start its own overscroll baseline; releasing
    // cancels any pending overscroll so it cannot fire after the finger is up.
    const onGestureReset = () => {
      overscroll = null;
    };
    const gestureResets: Array<() => void> = [];
    const addGestureReset = (
      win: Window | null | undefined,
      names: string[]
    ) => {
      if (!win) return;
      names.forEach((name) => {
        win.addEventListener(name, onGestureReset, {
          capture: true,
          passive: true,
        });
        gestureResets.push(() =>
          win.removeEventListener(name, onGestureReset, { capture: true })
        );
      });
    };

    iframeWin?.addEventListener("touchmove", onIframeTouch, {
      capture: true,
      passive: true,
    });
    iframeWin?.addEventListener("pointermove", onPointer, {
      capture: true,
      passive: true,
    });
    parentWin?.addEventListener("touchmove", onOuterTouch, {
      capture: true,
      passive: true,
    });
    if (parentWin && parentWin !== iframeWin) {
      parentWin.addEventListener("pointermove", onPointer, {
        capture: true,
        passive: true,
      });
    }
    addGestureReset(iframeWin, [
      "touchstart",
      "touchend",
      "touchcancel",
      "pointerdown",
      "pointerup",
      "pointercancel",
    ]);
    if (parentWin && parentWin !== iframeWin) {
      addGestureReset(parentWin, [
        "touchstart",
        "touchend",
        "touchcancel",
        "pointerdown",
        "pointerup",
        "pointercancel",
      ]);
    }
    outerTouchCleanup = () => {
      iframeWin?.removeEventListener("touchmove", onIframeTouch, {
        capture: true,
      });
      iframeWin?.removeEventListener("pointermove", onPointer, {
        capture: true,
      });
      parentWin?.removeEventListener("touchmove", onOuterTouch, {
        capture: true,
      });
      if (parentWin && parentWin !== iframeWin) {
        parentWin.removeEventListener("pointermove", onPointer, {
          capture: true,
        });
      }
      gestureResets.forEach((remove) => remove());
    };
  };

  const onSelectStart = () => {
    pinnedScrollLeft = doc.body.scrollLeft;
    pinnedScrollTop = doc.body.scrollTop;
    pointerPos = null;
    isTextSelected = false;
    pointerOnlyUntilClear = false;
    selectionBoundaryDir = null;
    overscroll = null;
    lastAnchorNode = null;
    lastAnchorOffset = -1;
    lastFocusNode = null;
    lastFocusOffset = -1;
    cancelAutoTurn();
    attachOuterTouch();
  };

  const onSelectionChange = () => {
    const sel = doc.getSelection();
    if (isValidSelection(sel)) {
      isTextSelected = true;
      if (pinnedScrollLeft === null) {
        pinnedScrollLeft = doc.body.scrollLeft;
        pinnedScrollTop = doc.body.scrollTop;
      }
      if (!outerTouchCleanup) {
        attachOuterTouch();
      }
      const selectionChanged =
        sel.anchorNode !== lastAnchorNode ||
        sel.anchorOffset !== lastAnchorOffset ||
        sel.focusNode !== lastFocusNode ||
        sel.focusOffset !== lastFocusOffset;
      if (selectionChanged) {
        lastAnchorNode = sel.anchorNode;
        lastAnchorOffset = sel.anchorOffset;
        lastFocusNode = sel.focusNode;
        lastFocusOffset = sel.focusOffset;
        selectionBoundaryDir = computeBoundaryDir(sel);
        overscroll = null;
        if (selectionBoundaryDir && pointerPos) {
          overscroll = {
            dir: selectionBoundaryDir,
            base: { x: pointerPos.x, y: pointerPos.y },
            startedAt: Date.now(),
          };
        }
      }
      if (!pointerOnlyUntilClear) {
        noteCorner(caretCornerNow());
      }
    } else {
      onSelectionCleared();
    }
  };

  const onTouchMove = (clientX: number, clientY: number) => {
    updatePointer(clientX, clientY);
  };

  const onSelectionCleared = () => {
    isTextSelected = false;
    pointerOnlyUntilClear = false;
    selectionBoundaryDir = null;
    overscroll = null;
    lastAnchorNode = null;
    lastAnchorOffset = -1;
    lastFocusNode = null;
    lastFocusOffset = -1;
    cancelAutoTurn();
    detachOuterTouch();
    pinnedScrollLeft = null;
    pinnedScrollTop = null;
    pointerPos = null;
  };

  const applyScrollPin = () => {
    if (
      !enableScrollPin ||
      !isTextSelected ||
      isAutoTurning ||
      pinnedScrollLeft === null
    ) {
      return;
    }
    if (doc.body.scrollLeft !== pinnedScrollLeft) {
      doc.body.scrollLeft = pinnedScrollLeft;
    }
    if (pinnedScrollTop !== null && pinnedScrollTop > 0) {
      if (doc.body.scrollTop !== pinnedScrollTop) {
        doc.body.scrollTop = pinnedScrollTop;
      }
    }
  };

  return {
    onSelectStart,
    onSelectionChange,
    onTouchMove,
    onSelectionCleared,
    cancelAutoTurn,
    applyScrollPin,
    hasActiveSelection: () => isTextSelected,
  };
};
