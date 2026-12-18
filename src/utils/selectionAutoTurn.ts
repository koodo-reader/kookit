// Keeps the text selection scroll-pinned on Android and notifies the native
// layer when a selection becomes active/inactive. The actual corner guide line
// and forward page turn are rendered and driven by the React Native layer so
// they stay fixed to the screen edges on both platforms.

declare var window: any;

export const isValidSelection = (sel: Selection | null): boolean =>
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
  const { doc, render, readerMode, format, enableScrollPin = false } = options;

  if (readerMode === "scroll" || format === "PDF") {
    return null;
  }

  let isTextSelected = false;
  let reportedActive = false;
  let isAutoTurning = false;
  let pinnedScrollLeft: number | null = null;
  let pinnedScrollTop: number | null = null;

  const reportSelectionState = (active: boolean) => {
    if (reportedActive === active) return;
    reportedActive = active;
    try {
      window.ReactNativeWebView?.postMessage(
        JSON.stringify({ event: "selection-state", active })
      );
    } catch {
      // ignore if running outside React Native WebView
    }
  };

  const onSelectStart = () => {
    pinnedScrollLeft = doc.body.scrollLeft;
    pinnedScrollTop = doc.body.scrollTop;
    const active = isValidSelection(doc.getSelection());
    isTextSelected = active;
    reportSelectionState(active);
  };

  const onSelectionChange = () => {
    const sel = doc.getSelection();
    if (isValidSelection(sel)) {
      isTextSelected = true;
      if (pinnedScrollLeft === null) {
        pinnedScrollLeft = doc.body.scrollLeft;
        pinnedScrollTop = doc.body.scrollTop;
      }
      reportSelectionState(true);
    } else {
      onSelectionCleared();
    }
  };

  const onSelectionCleared = () => {
    isTextSelected = false;
    reportSelectionState(false);
    pinnedScrollLeft = null;
    pinnedScrollTop = null;
  };

  const performTurn = (direction: "next" | "prev") => {
    if (isAutoTurning) return;
    isAutoTurning = true;
    const turning = direction === "next" ? render.next() : render.prev();
    Promise.resolve(turning).finally(() => {
      pinnedScrollLeft = doc.body.scrollLeft;
      pinnedScrollTop = doc.body.scrollTop;
      isAutoTurning = false;
    });
  };

  window.__kookitSelectionNextPage = () => performTurn("next");
  window.__kookitSelectionPrevPage = () => performTurn("prev");

  const cancelAutoTurn = () => {};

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
    onTouchMove: () => {},
    onSelectionCleared,
    cancelAutoTurn,
    applyScrollPin,
    hasActiveSelection: () => isTextSelected,
  };
};
