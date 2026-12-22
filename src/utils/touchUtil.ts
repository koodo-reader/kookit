import rangy from "rangy/lib/rangy-core.js";
import { createSelectionAutoTurn } from "./selectionAutoTurn";
import { isRevertDirection, isRevertInput } from "./layoutUtil";

import { getSectionGap, PAGE_TURN_DURATION } from "./common";
import { isElementFootnote } from "./navigationUtil";
declare var window: any;
let isDragging = false;
let lastPinchZoomTime = 0;
let pinchZoomed = false;

// PDF 与漫画（CB 系列）、PPTX、XPS、DjVu、OFD 共用"外层 iframe 承载滚动"的多 iframe 分页结构
export const isPaginatedFormat = (format: string) => {
  return (
    format === "PDF" ||
    format === "PPTX" ||
    format === "XPS" ||
    format === "OXPS" ||
    format === "DJVU" ||
    format === "DJV" ||
    format === "OFD" ||
    format === "COMIC" ||
    !!(format && format.startsWith("CB"))
  );
};

// 双指缩放 PDF 结束后发送 pinch-zoom 消息，Android/iOS 共用
export const onPinchZoomEnd = function (
  event: any,
  render: any,
  format: string
) {
  if (!pinchZoomed) return;
  pinchZoomed = false;
  if (format !== "PDF") return;
  if (window.visualViewport.scale <= 1.01) return;
  // Debounce: 与上次发送间隔不足 1 秒则跳过
  let now = Date.now();
  if (now - lastPinchZoomTime < 1000) return;
  lastPinchZoomTime = now;
  let target: any = event.target;
  let ownerDoc = target.ownerDocument;
  let targetIframe = ownerDoc?.defaultView?.frameElement;
  let id = targetIframe?.getAttribute("id") || "";
  let chapterDocIndex = id ? parseInt(id.split("-").reverse()[0]) : 0;
  window.ReactNativeWebView.postMessage(
    JSON.stringify({
      event: "pinch-zoom",
      chapterDocIndex: chapterDocIndex,
      scale: window.visualViewport.scale,
    })
  );
  render.handleRenderPDFChapter(chapterDocIndex, true);
};
// 直接子元素过多时逐个提升合成层同样会拖慢每帧合成，退回原生滚动路径
const SLIDE_TRANSFORM_THRESHOLD = 10000;

export const slideAnimateTo = (
  direction: string,
  format: string,
  doc: any,
  outerDoc: any,
  element: any,
  render: any,
  gap: number
) => {
  let pageWidth = element.clientWidth + gap;
  let tempDoc = isPaginatedFormat(format) ? outerDoc : doc;
  const revertDirection = isRevertDirection();
  const toLogical = (value: number) => (revertDirection ? -value : value);
  const toScroll = (value: number) => (revertDirection ? -value : value);

  // Stop any ongoing touch-move dragging immediately so onTouchMove
  // no longer modifies scrollLeft while the animation is running.
  isDragging = false;

  // Clean up any existing animation
  if (window.scrollAnimationId) {
    cancelAnimationFrame(window.scrollAnimationId);
    window.scrollAnimationId = null;
  }

  const maxScroll = Math.max(0, tempDoc.body.scrollWidth - element.clientWidth);
  const logicalScrollLeft = toLogical(tempDoc.body.scrollLeft);

  if (maxScroll - logicalScrollLeft < 10 && direction === "right") {
    render.next();
    return;
  }
  if (logicalScrollLeft <= 0.5 && direction === "left") {
    render.prev();
    return;
  }

  // Improved snapping logic（统一在逻辑偏移空间计算）
  let snapLogical;
  const currentPage = Math.round(logicalScrollLeft / pageWidth);

  if (direction === "left") {
    snapLogical = (currentPage - 1) * pageWidth;
  } else if (direction === "right") {
    snapLogical = (currentPage + 1) * pageWidth;
  } else {
    snapLogical = currentPage * pageWidth;
  }

  // Clamp to valid range. 只有目标位置越过文档末端（或距末端不足 10px）时
  // 才吸附到最大滚动位置；不能按“剩余不足一整页”判断，否则双页模式末屏
  // 只占半屏时会把相邻页误判为末页而跳过。
  if (snapLogical > maxScroll || maxScroll - snapLogical < 10) {
    snapLogical = maxScroll;
  }
  snapLogical = Math.max(0, snapLogical);
  const snapX = toScroll(snapLogical);

  const startLeft = tempDoc.body.scrollLeft;
  const distance = snapX - startLeft;

  // 如果无需滚动，直接返回
  if (Math.abs(distance) < 0.5) {
    render.record();
    return;
  }

  const duration = PAGE_TURN_DURATION;

  const body = tempDoc.body;
  window.isSwiping = true;

  // iOS WKWebView 对滚动根（documentElement/body）做 transform 后，
  // 清除 transform 时容易留下空白页，移动端 RTL 统一改用原生滚动动画
  const useTransform =
    !revertDirection && body.scrollWidth <= SLIDE_TRANSFORM_THRESHOLD;

  if (!useTransform) {
    // 原生滚动方案：rAF 驱动 scrollLeft，滚动只绘制视口内容，
    // 性能与页面元素数量无关，适合内容庞大的章节
    body.style.willChange = "scroll-position";

    let resolved = false;
    const cleanup = () => {
      if (resolved) return;
      resolved = true;

      body.style.willChange = "";
      body.scrollLeft = snapX;
      render.record();
      isDragging = false;
      window.isSwiping = false;
    };

    let startTime: number | null = null;
    const easeOutCubic = (t: number) => 1 - Math.pow(1 - t, 3);
    const step = (now: number) => {
      if (resolved) return;
      if (startTime === null) startTime = now;
      const progress = Math.min(1, (now - startTime) / duration);
      body.scrollLeft = startLeft + distance * easeOutCubic(progress);
      if (progress < 1) {
        window.scrollAnimationId = requestAnimationFrame(step);
      } else {
        cleanup();
      }
    };
    window.scrollAnimationId = requestAnimationFrame(step);
    return;
  }

  // transform 方案：把整份文档作为单个合成层平移，合成开销固定，
  // 元素较少时相比逐帧重绘更顺滑
  const docElement = tempDoc.documentElement;

  docElement.style.willChange = "transform";
  docElement.style.transform = "translateX(0px)";
  docElement.style.transition = "none";

  docElement.getBoundingClientRect();

  docElement.style.transition = `transform ${duration}ms cubic-bezier(0.25, 0.46, 0.45, 0.94)`;
  docElement.style.transform = `translateX(${-distance}px)`;

  let resolved = false;
  const cleanup = () => {
    if (resolved) return;
    resolved = true;

    docElement.style.willChange = "";
    docElement.style.transform = "";
    docElement.style.transition = "";

    body.scrollLeft = snapX;

    if (Math.abs(body.scrollLeft - snapX) > 0.5) {
      requestAnimationFrame(() => {
        body.scrollLeft = snapX;
        render.record();
        isDragging = false;
        window.isSwiping = false;
      });
      return;
    }

    render.record();
    isDragging = false;
    window.isSwiping = false;
  };

  const onTransitionEnd = (e: TransitionEvent) => {
    if (e.target === docElement && e.propertyName === "transform") {
      docElement.removeEventListener("transitionend", onTransitionEnd);
      cleanup();
    }
  };
  docElement.addEventListener("transitionend", onTransitionEnd);

  window.scrollAnimationId = setTimeout(cleanup, duration + 50) as any;
};
export async function blobUrlToBase64(blobUrl: string): Promise<string> {
  try {
    // 1. 获取Blob数据
    const response = await fetch(blobUrl);
    const blob = await response.blob();

    // 2. 将Blob转换为Base64
    const base64: string = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onloadend = () => resolve(reader.result as string); // 成功时返回Base64字符串
      reader.onerror = reject; // 失败时拒绝Promise
      reader.readAsDataURL(blob); // 开始读取
    });

    return base64; // 返回形如 "data:image/png;base64,..." 的字符串
  } catch (error) {
    console.error("转换失败:", error);
    throw error; // 抛出错误
  }
}
function getScreenLeftOffset() {
  if (window.visualViewport) {
    return window.visualViewport.offsetLeft;
  } else {
    // 回退到滚动偏移量，注意可能不准确
    return window.pageXOffset || document.documentElement.scrollLeft || 0;
  }
}
function getScreenTopOffset() {
  if (window.visualViewport) {
    return window.visualViewport.offsetTop;
  } else {
    // 回退到滚动偏移量，注意可能不准确
    return window.pageYOffset || document.documentElement.scrollTop || 0;
  }
}
const preventLinkNavigation = async (event: any, doc: any, render: any) => {
  const target = event.target;
  if (!target) return;
  // 先判断是否命中链接，非链接点击不拦截，避免吞掉阅读区内其他可点击元素（如速读播放按钮）的点击事件
  let href = render.getTargetHref(event);
  if (!href) return;
  event.preventDefault();
  event.stopPropagation();
  let beforeLocation = { ...render.getPosition() };
  let result = await render.handleLinkJump(href, event);
  if (!result.handled) {
    return false;
  }
  if (result.external) {
    window.ReactNativeWebView.postMessage(
      JSON.stringify({
        event: "link-clicked",
        href: href,
        footnote: "",
        ...result,
      })
    );
    return true;
  }
  if (result.redirectChapter) {
    window.ReactNativeWebView.postMessage(
      JSON.stringify({
        event: "link-clicked",
        bookLocation: beforeLocation,
        ...result,
      })
    );
    return true;
  }
  if (!result.node) {
    return true;
  }
  let footnoteResult = await render.getFootnoteContent(result.node);
  window.ReactNativeWebView.postMessage(
    JSON.stringify({
      event: "link-clicked",
      href: href,
      footnote: !footnoteResult.handled ? "" : footnoteResult.content,
      rect: event.target.getBoundingClientRect(),
      ...result,
    })
  );
  return true;
};
function findLinkElement(element) {
  // Check if the element itself is a link
  if (element.tagName === "A") {
    return element;
  }

  // Traverse up the DOM tree to check for parent links
  // This handles cases where the click target is a child element inside a link
  let currentElement = element;
  while (currentElement && currentElement.tagName !== "BODY") {
    if (currentElement.tagName === "A") {
      return currentElement;
    }
    currentElement = currentElement.parentElement;
  }

  return null;
}
// iOS WKWebView 没有 Android WebView 的触摸校正（touch adjustment），
// 脚注引用（如 <a href="#Fn1"><sup>1</sup></a>）的命中盒只有一个字符宽，
// 点偏几像素就会落到正文上并触发翻页/菜单。点击时按矩形距离找落点附近
// 最近的脚注链接，给脚注引用留出约一指的点击容差。
const FOOTNOTE_TAP_SLOP = 16;
function findNearbyFootnoteLink(
  doc: Document,
  x: number,
  y: number,
  radius: number = FOOTNOTE_TAP_SLOP
): HTMLElement | null {
  const links = doc.querySelectorAll("a[href]");
  let best: HTMLElement | null = null;
  let bestDistance = Infinity;
  const maxDistance = radius * radius;
  for (let index = 0; index < links.length; index++) {
    const link = links[index] as HTMLElement;
    if (!isElementFootnote(link)) continue;
    const rect = link.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) continue;
    const dx =
      x < rect.left ? rect.left - x : x > rect.right ? x - rect.right : 0;
    const dy =
      y < rect.top ? rect.top - y : y > rect.bottom ? y - rect.bottom : 0;
    const distance = dx * dx + dy * dy;
    if (distance <= maxDistance && distance < bestDistance) {
      bestDistance = distance;
      best = link;
    }
  }
  return best;
}
function getTouchAction(
  col: number,
  row: number,
  touchControlRule: any,
  revertDirection: boolean = false
) {
  //根据col和row获取对应的区域编号，从左到右，从上到下，1-9
  const areaIndex = row * 3 + col + 1; // 1-9
  //如果区域编号在touchControlRule中存在，则返回对应的action
  let action = "right";
  if (touchControlRule.layout["A"].area.includes(areaIndex)) {
    action = touchControlRule["touchControlA"];
  } else if (touchControlRule.layout["B"].area.includes(areaIndex)) {
    action = touchControlRule["touchControlB"];
  } else if (touchControlRule.layout["C"].area.includes(areaIndex)) {
    action = touchControlRule["touchControlC"];
  }
  if (revertDirection) {
    // RTL 下触控区域整体镜像：左区=下一页，右区=上一页
    if (action === "left") return "right";
    if (action === "right") return "left";
  }
  return action;
}
const getSelectionSentence = (doc: any): string => {
  let sel = doc.getSelection();
  if (!sel || !sel.toString().trim()) return "";
  try {
    let range = sel.getRangeAt(0);
    let container = range.commonAncestorContainer;
    // Walk up to a text-containing element
    let el: Node | null =
      container.nodeType === Node.TEXT_NODE
        ? container.parentElement
        : container;
    let fullText = (el as Element)?.textContent || "";
    let selectedText = sel.toString().trim();
    // Split after sentence-ending punctuation (avoid lookbehind for old WebViews)
    let sentences =
      fullText
        .match(/[^.!?。！？]*[.!?。！？]?/g)
        ?.filter((s) => s.length > 0) ?? [];
    for (let s of sentences) {
      if (s.includes(selectedText)) {
        return s.trim();
      }
    }
    // Fallback: return the whole text content of the container
    return fullText.trim().substring(0, 200); // Limit to 200 chars to avoid huge messages
  } catch {
    // ignore
  }

  return "";
};
export const addAndroidTouchEvent = (
  doc: Document,
  iframe: any,
  element: HTMLElement,
  readerMode: string,
  animation: string,
  format: string,
  touchControlRule: any,
  render: any
) => {
  let iWin: any = iframe.contentWindow || iframe.contentDocument?.defaultView;
  let outerDoc: any = render.getDocument();
  let touchStartTime = 0;
  let touchStartX = 0;
  let touchStartY = 0;
  let lastTouchEnd = 0;
  const swipeThreshold = 30; // Minimum distance in pixels to be considered a swipe
  const timeThreshold = 500; // Maximum time in milliseconds to be considered a tap
  let gap = getSectionGap(element.clientWidth);
  let pageWidth = element.clientWidth + gap;
  const revertDirection = isRevertInput();
  const selectionAutoTurn = createSelectionAutoTurn({
    element,
    iframe,
    doc,
    render,
    readerMode,
    format,
    enableScrollPin: true,
  });
  let onTouchEnd = function (event) {
    window.isSwiping = false;
    // 拖拽结束后清除硬件加速用的 transform，避免 body 长期作为 fixed 定位元素的
    // 包含块，导致段落模式/速读模式等悬浮控件在翻页后随内容滚动而错位失效
    doc.body.style.transform = "";

    let now = new Date().getTime();
    if (now - lastTouchEnd <= 300) {
      event.preventDefault();
      // 段落/速读/阅读尺模式下快速连点是主要交互，不吞掉 300ms 内的连续点击
      if (
        render.isParagraphMode !== "yes" &&
        render.isSpeedReading !== "yes" &&
        render.isReadingRuler !== "yes"
      ) {
        return;
      }
    }
    lastTouchEnd = now;
    // onPinchZoomEnd(event, render, format);
    const touch = event.changedTouches[0];
    const touchEndTime = Date.now();
    let touchEndX = touch.screenX;
    let touchEndY = touch.screenY;

    const timeDiff = touchEndTime - touchStartTime;
    const distX = touchEndX - touchStartX;
    const distY = touchEndY - touchStartY;
    // 墨水屏模式下的animation为none，需要关闭动画
    if (
      isDragging &&
      (animation === "mimical" || animation === "none") &&
      readerMode !== "scroll"
    ) {
      isDragging = false;
      // animation 为 none 时 mouseUpHandler 未安装，防御性调用避免
      // TypeError 中断 touchend 的后续 tap 分类
      render.mouseUpHandler?.(event);
      if (revertDirection) {
        if (
          touch.screenX > (window.innerWidth / 4) * 1 &&
          touchEndX - touchStartX > 0
        ) {
          render.next();
          isDragging = false;
        } else if (
          touch.screenX < (window.innerWidth / 4) * 3 &&
          touchEndX - touchStartX < 0
        ) {
          render.prev();
          isDragging = false;
        }
      } else if (
        touch.screenX < (window.innerWidth / 4) * 3 &&
        touchEndX - touchStartX < 0
      ) {
        render.next();
        isDragging = false;
      } else if (
        touch.screenX > (window.innerWidth / 4) * 1 &&
        touchEndX - touchStartX > 0
      ) {
        render.prev();
        isDragging = false;
      }
      setTimeout(() => {
        let bookDiv = document.getElementById("book");
        if (bookDiv) {
          bookDiv.style.display = "none";
        }
      }, 400);

      return;
    }
    // Replace the scrollTo implementation with this optimized version

    if (isDragging && animation === "sliding" && readerMode !== "scroll") {
      const dragPercentage = Math.abs(distX) / window.innerWidth;
      const dragThreshold = 0.1; // Only 10% drag needed to change page
      const dragToPrev = revertDirection ? distX < 0 : distX > 0;
      const dragToNext = revertDirection ? distX > 0 : distX < 0;

      if (dragToPrev && dragPercentage > dragThreshold) {
        slideAnimateTo("left", format, doc, outerDoc, element, render, gap);
      } else if (dragToNext && dragPercentage > dragThreshold) {
        slideAnimateTo("right", format, doc, outerDoc, element, render, gap);
      } else {
        // Stay on current page
        slideAnimateTo("stay", format, doc, outerDoc, element, render, gap);
      }

      return;
    }
    var selectedText = iWin.getSelection().toString();
    var isSwiping =
      Math.abs(distX) >= swipeThreshold || Math.abs(distY) >= swipeThreshold;
    if (selectedText && (!isPaginatedFormat(format) || !isSwiping)) {
      window.ReactNativeWebView.postMessage(
        JSON.stringify({
          event: "select-text-after-touch",
          selectedText: selectedText,
        })
      );
      return;
    }
    if (!selectedText) {
      selectionAutoTurn?.onSelectionCleared();
    }
    if (timeDiff > timeThreshold) {
      const target: any = event.target;
      if (!target) return;
      let linkElement = findLinkElement(target);
      if (linkElement) {
        return;
      }
      // 按住图片后滚动（scroll 模式上下滑动、翻页模式拖动翻页）时手指位移明显，
      // 不是想查看图片，只有按在图片上没怎么动的"长按"才触发
      if (
        Math.abs(distX) < swipeThreshold &&
        Math.abs(distY) < swipeThreshold
      ) {
        if (target.tagName === "IMG" || target.tagName === "image") {
          const imgSrc = target.src || target.getAttribute("xlink:href");
          //blob to base64
          if (imgSrc.startsWith("blob:")) {
            blobUrlToBase64(imgSrc).then((base64) => {
              window.ReactNativeWebView.postMessage(
                JSON.stringify({ event: "view-image", imgSrc: base64 })
              );
            });
          }
          return;
        }
      }
    }
    if (
      timeDiff < timeThreshold &&
      Math.abs(distX) < swipeThreshold &&
      Math.abs(distY) < swipeThreshold
    ) {
      var width = window.innerWidth;
      var height = window.innerHeight;

      var cellWidth = width / 3;
      var cellHeight = height / 3;
      var col = Math.floor(touchEndX / cellWidth);
      var row = Math.floor(touchEndY / cellHeight);
      var result = getTouchAction(col, row, touchControlRule, revertDirection);
      // 段落/速读/阅读尺模式下点击直接推进，优先于滑动翻页动画
      if (
        render.isParagraphMode === "yes" ||
        render.isSpeedReading === "yes" ||
        render.isReadingRuler === "yes"
      ) {
        if (result === "right") {
          render.next();
          return;
        } else if (result === "left") {
          render.prev();
          return;
        }
      }
      if (animation === "sliding" && readerMode !== "scroll") {
        if (result === "right") {
          slideAnimateTo("right", format, doc, outerDoc, element, render, gap);
          return;
        } else if (result === "left") {
          slideAnimateTo("left", format, doc, outerDoc, element, render, gap);
          return;
        }
      }
      window.ReactNativeWebView.postMessage(JSON.stringify({ event: result }));
    } else if (
      Math.abs(distX) >= swipeThreshold ||
      Math.abs(distY) >= swipeThreshold
    ) {
      window.ReactNativeWebView.postMessage(JSON.stringify({ event: "swipe" }));
      if (
        readerMode === "scroll" &&
        Math.abs(
          element.scrollHeight - element.scrollTop - element.clientHeight
        ) < 10
      ) {
        window.ReactNativeWebView.postMessage(
          JSON.stringify({ event: "scroll-bottom" })
        );
      }
      if (readerMode === "scroll" && element.scrollTop === 0) {
        window.ReactNativeWebView.postMessage(
          JSON.stringify({ event: "scroll-top" })
        );
      }
    }
  };
  let onTouchStart = function (event) {
    touchStartTime = Date.now();
    const target = event.target;
    if (!target) return;

    const linkElement = findLinkElement(target);
    if (linkElement) {
      return;
    }

    if (event.touches.length > 1) {
      event.preventDefault();
      pinchZoomed = true;
    }
    const touch = event.touches[0];

    touchStartX = touch.screenX;
    touchStartY = touch.screenY;
  };

  let lastTouchX = 0;

  let onTouchMove = function (event) {
    const selectedText = iWin.getSelection().toString().trim();
    if (selectedText) {
      const touch = event.touches[0];
      selectionAutoTurn?.onTouchMove(touch.clientX, touch.clientY);
      return;
    }

    // Skip handling if not dragging yet and still determining direction
    if (!isDragging && Math.abs(event.touches[0].screenX - touchStartX) <= 10) {
      return;
    }

    // Prevent default to stop browser scroll behavior
    event.preventDefault();
    if (window.visualViewport.scale > 1 && isPaginatedFormat(format)) {
      event.preventDefault();
      return;
    }
    const touch = event.touches[0];
    const touchCurrentX = touch.screenX;
    const touchCurrentY = touch.screenY;

    // Calculate distance moved
    const distX = touchCurrentX - touchStartX;
    const distY = touchCurrentY - touchStartY;
    if (Math.abs(distX) > 10 || Math.abs(distY) > 10) {
      window.isSwiping = true;
    }

    // Only start dragging if horizontal movement is greater than vertical
    if (
      !isDragging &&
      Math.abs(distX) > Math.abs(distY) &&
      Math.abs(distX) > 10
    ) {
      isDragging = true;
      lastTouchX = touchCurrentX;
      // Apply hardware acceleration to the body
      doc.body.style.transform = "translateZ(0)";
      if (animation === "mimical" && readerMode !== "scroll") {
        let bookDiv = document.getElementById("book");
        if (bookDiv) {
          bookDiv.style.display = "block";
          render.mouseDownHandler(event);
        }
      }
      return;
    }
    if (isDragging && animation === "mimical" && readerMode !== "scroll") {
      render.mouseMoveHandler(event);
    }
    // If we're in dragging mode, apply direct transform for better performance
    if (isDragging && animation === "sliding" && readerMode !== "scroll") {
      let tempDoc = isPaginatedFormat(format) ? outerDoc : doc;
      // Calculate the delta since last move event
      const deltaX = touchCurrentX - lastTouchX;

      const currentScrollLeft = tempDoc.body.scrollLeft;
      tempDoc.body.scrollLeft = currentScrollLeft - deltaX;

      // Update last position
      lastTouchX = touchCurrentX;

      // Request animation frame for smoother updates (optional)
      requestAnimationFrame(() => {
        // Additional visual feedback can be added here
      });
    }
  };
  doc.addEventListener("touchend", onTouchEnd, false);
  doc.addEventListener("touchstart", onTouchStart, false);
  doc.addEventListener("touchmove", onTouchMove, false);
  // 拖拽被外层手势系统（如 RN GestureDetector）接管时 WebView 收到的是
  // touchcancel 而非 touchend；若不重置拖拽状态，isDragging 会一直残留，
  // 后续所有 touchend 都被劫持进翻页分支，tap 分类（左右翻页/中央菜单）失效
  doc.addEventListener(
    "touchcancel",
    () => {
      isDragging = false;
      pinchZoomed = false;
    },
    false
  );
  doc.addEventListener(
    "pointermove",
    (event) => {
      if (!iWin.getSelection().toString().trim()) return;
      selectionAutoTurn?.onTouchMove(event.clientX, event.clientY);
    },
    { passive: true }
  );
  // Add this with the other event listeners
  doc.addEventListener(
    "click",
    (event) => {
      preventLinkNavigation(event, doc, render);
    },
    true
  ); // Use capturing phase

  let startSelectionTime = 0;
  let selectionCount = 0;
  let triggerSelectionMenu = async (event: any) => {
    const selectedText = iWin.getSelection().toString().trim();
    if (selectedText) {
      var range = iWin.getSelection().getRangeAt(0);
      let pageSize = render.getPageSize();
      var rect = range.getBoundingClientRect();
      if (format === "PDF") {
        let clientRects = range.getClientRects();
        if (clientRects.length > 0) {
          //combine all the rects
          clientRects = Array.from(clientRects).filter((item: any) => {
            return (
              Math.abs(item.height - pageSize.sectionHeight) > 10 &&
              Math.abs(item.width - pageSize.sectionWidth) > 10 &&
              item.height > 0 &&
              item.width > 0
            );
          });
          let minTop = Infinity;
          let minLeft = Infinity;
          let maxBottom = -Infinity;
          let maxRight = -Infinity;

          for (let i = 0; i < clientRects.length; i++) {
            const rect = clientRects[i];
            minTop = Math.min(minTop, rect.top);
            minLeft = Math.min(minLeft, rect.left);
            maxBottom = Math.max(maxBottom, rect.bottom);
            maxRight = Math.max(maxRight, rect.right);
          }

          // Create the combined rectangle object
          const combinedRect = {
            top: minTop,
            left: minLeft,
            bottom: maxBottom,
            right: maxRight,
            width: maxRight - minLeft,
            height: maxBottom - minTop,
          };
          rect = combinedRect;
        }
      }
      var position: any = {
        top: rect.top - element.scrollTop,
        left: rect.left,
        width: rect.width,
        height: rect.height,
        screenWidth: window.innerWidth,
        screenHeight: window.innerHeight,
        sectionHeight: pageSize.sectionHeight,
        sectionWidth: pageSize.sectionWidth,
        gap: pageSize.gap,
        scale: window.visualViewport.scale,
        offsetLeft: offsetLeft,
        offsetTop: offsetTop,
      };
      rangy.init();
      let charRange = null;
      if (format === "PDF") {
        try {
          let target: any = event.target;
          let targetIframe = target.ownerDocument?.defaultView?.frameElement;
          let id = targetIframe?.getAttribute("id") || "";
          let chapterDocIndex = id ? parseInt(id.split("-").reverse()[0]) : 0;
          charRange = await render.getHighlightCoords(chapterDocIndex);
          position.chapterDocIndex = chapterDocIndex + "";
          let subContainer = targetIframe.parentElement;
          if (subContainer) {
            position.top =
              position.top +
              parseFloat(subContainer.getBoundingClientRect().top);
          }
        } catch (error) {
          console.error("Error getting highlight coords:", error);
        }
      } else {
        charRange = await render.getHighlightCoords();
      }
      let sentence = getSelectionSentence(doc);
      window.ReactNativeWebView.postMessage(
        JSON.stringify({
          event: "select-text",
          selectedText: selectedText,
          sentence: sentence,
          position: position,
          range: charRange,
        })
      );
    }
  };
  doc.body.oncontextmenu = function (event) {
    const target: any = event.target;
    if (!target) return;
    let linkElement = findLinkElement(target);
    if (linkElement) {
      return;
    }
    if (target.tagName === "IMG" || target.tagName === "image") {
      const imgSrc = target.src || target.getAttribute("xlink:href");
      //blob to base64
      if (imgSrc.startsWith("blob:")) {
        blobUrlToBase64(imgSrc).then((base64) => {
          window.ReactNativeWebView.postMessage(
            JSON.stringify({ event: "view-image", imgSrc: base64 })
          );
        });
      }
      return;
    }
    if (Date.now() - startSelectionTime < 100) {
      setTimeout(() => {
        if (selectionCount === 1) {
          triggerSelectionMenu(event);
        }
      }, 600);
    } else {
      triggerSelectionMenu(event);
    }

    event.preventDefault();
    event.stopPropagation();

    return false;
  };
  let scrollLeft = 0;
  let scrollTop = 0;
  let offsetLeft = 0;
  let offsetTop = 0;
  doc.addEventListener(
    "selectstart",
    (event) => {
      selectionCount = 0;
      startSelectionTime = Date.now();
      offsetLeft = getScreenLeftOffset();
      offsetTop = getScreenTopOffset();
      if (readerMode === "scroll") return;
      selectionAutoTurn?.onSelectStart();
      if (format === "PDF") {
        scrollLeft = doc.body.scrollLeft;
        scrollTop = doc.body.scrollTop;
      }
    },
    false
  );
  let lastSelectionChangeTime = 0;
  const SELECTION_THROTTLE_DELAY = 3000; // 3秒
  let selectionMenuTimer: any = null; // 新增: 用于延迟触发选择菜单的计时器

  doc.addEventListener(
    "selectionchange",
    (event) => {
      // 新增: 清除之前的定时器
      if (format !== "PDF") {
        if (selectionMenuTimer) {
          clearTimeout(selectionMenuTimer);
        }

        // 新增: 设置3秒后触发选择菜单
        selectionMenuTimer = setTimeout(() => {
          triggerSelectionMenu(event);
          selectionMenuTimer = null;
        }, 1000);
      }
      const selectedText = iWin.getSelection().toString().trim();
      if (!selectedText) {
        selectionAutoTurn?.onSelectionCleared();
        return;
      }
      if (selectionAutoTurn) {
        selectionAutoTurn.onSelectionChange();
      } else {
        if (scrollLeft > 0) {
          doc.body.scrollLeft = scrollLeft;
        }
        if (scrollTop > 0) {
          doc.body.scrollTop = scrollTop;
        }
      }
      selectionCount++;

      const now = Date.now();

      // 检查是否超过3秒间隔
      if (now - lastSelectionChangeTime >= SELECTION_THROTTLE_DELAY) {
        // 更新最后触发时间
        lastSelectionChangeTime = now;

        // 执行原有逻辑
        window.ReactNativeWebView.postMessage(
          JSON.stringify({ event: "selection-change" })
        );
      }
    },
    false
  );
  doc.addEventListener("scroll", () => {
    if (readerMode === "single" || readerMode === "double") {
      if (selectionAutoTurn) {
        selectionAutoTurn.applyScrollPin();
      } else {
        const selectedText = iWin.getSelection().toString().trim();
        if (selectedText && scrollLeft > 0) {
          doc.body.scrollLeft = scrollLeft;
        }
        if (selectedText && scrollTop > 0) {
          doc.body.scrollTop = scrollTop;
        }
      }
    }
  });
};

export const addAppleTouchEvent = (
  doc: Document,
  iframe: any,
  element: HTMLElement,
  readerMode: string,
  animation: string,
  format: string,
  touchControlRules: any,
  render: any
) => {
  let iWin: any = iframe.contentWindow || iframe.contentDocument?.defaultView;
  let outerDoc: any = render.getDocument();
  let touchStartTime = 0;
  let touchStartX = 0;
  let touchStartY = 0;
  let lastTouchEnd = 0;
  let lastSelectEnd = 0;
  let swipeThreshold = 30; // Minimum distance in pixels to be considered a swipe
  const timeThreshold = 500; // Maximum time in milliseconds to be considered a tap
  let gap = getSectionGap(element.clientWidth);
  const revertDirection = isRevertInput();
  const selectionAutoTurn = createSelectionAutoTurn({
    element,
    iframe,
    doc,
    render,
    readerMode,
    format,
    enableScrollPin: false,
  });
  let lastPostedSelectionText = "";
  let pendingSelectionText = "";
  let pendingFootnoteLink: HTMLElement | null = null;
  let selectionPollTimer: any = null;
  // 选区存在期间轮询一次（拖拽选区手柄时 touchend 不会再次触发）
  const SELECTION_POLL_DELAY = 250;
  let postSelectText = async () => {
    const selectedText = iWin.getSelection().toString().trim();
    if (!selectedText) return;
    lastPostedSelectionText = selectedText;
    var range = iWin.getSelection().getRangeAt(0);
    var rect = range.getBoundingClientRect();
    var pageSize = render.getPageSize();
    var position: any = {
      top: rect.top - element.scrollTop,
      left: rect.left,
      width: rect.width,
      height: rect.height,
      screenWidth: window.innerWidth,
      screenHeight: window.innerHeight,
      sectionHeight: pageSize.sectionHeight,
      sectionWidth: pageSize.sectionWidth,
      gap: pageSize.gap,
      scale: window.visualViewport.scale,
      offsetLeft: getScreenLeftOffset(),
      offsetTop: getScreenTopOffset(),
    };
    rangy.init();
    let charRange = null;
    if (format === "PDF") {
      let id = iframe?.getAttribute("id") || "";
      let chapterDocIndex = id ? parseInt(id.split("-").reverse()[0]) : 0;
      position.chapterDocIndex = chapterDocIndex + "";
      charRange = await render.getHighlightCoords(chapterDocIndex);
      let subContainer = iframe.parentElement;
      if (subContainer) {
        position.top =
          position.top + parseFloat(subContainer.getBoundingClientRect().top);
      }
    } else {
      charRange = await render.getHighlightCoords();
    }
    let sentence = getSelectionSentence(doc);
    window.ReactNativeWebView.postMessage(
      JSON.stringify({
        event: "select-text",
        selectedText: selectedText,
        sentence: sentence,
        position: position,
        range: charRange,
      })
    );
  };
  // iOS 拖拽选区手柄扩选时不会再次触发 touchend，handle 拖拽也不一定按步触发
  // selectionchange（Android 则有 triggerSelectionMenu 定时重推），所以选区存在期间
  // 用轮询兜底：文字连续变化时不推，稳定一个轮询周期后把最新的文字/位置/字符范围
  // 重新推一次 select-text。文字与上次推送相同则跳过——RN 侧把重复的
  // select-text 当作“再次点击选区取消选中”。
  let pollSelection = () => {
    if (selectionPollTimer) return;
    selectionPollTimer = setInterval(() => {
      const selectedText = iWin.getSelection().toString().trim();
      if (!selectedText) {
        lastPostedSelectionText = "";
        pendingSelectionText = "";
        clearInterval(selectionPollTimer);
        selectionPollTimer = null;
        return;
      }
      if (selectedText === lastPostedSelectionText) {
        pendingSelectionText = "";
        return;
      }
      if (selectedText !== pendingSelectionText) {
        pendingSelectionText = selectedText;
        return;
      }
      pendingSelectionText = "";
      postSelectText();
    }, SELECTION_POLL_DELAY);
  };
  let onTouchEnd = async function (event) {
    window.isSwiping = false;
    let now = new Date().getTime();
    if (now - lastTouchEnd <= 300) {
      event.preventDefault();
      // 段落/速读/阅读尺模式下快速连点是主要交互，不吞掉 300ms 内的连续点击
      if (
        render.isParagraphMode !== "yes" &&
        render.isSpeedReading !== "yes" &&
        render.isReadingRuler !== "yes"
      ) {
        return;
      }
    }
    lastTouchEnd = now;
    // iOS 上极易崩溃，所以注释掉
    // onPinchZoomEnd(event, render, format);
    const touch = event.changedTouches[0];
    const touchEndTime = Date.now();
    const touchEndX = touch.screenX;
    const touchEndY = touch.screenY;
    const timeDiff = touchEndTime - touchStartTime;
    const distX = touchEndX - touchStartX;
    const distY = touchEndY - touchStartY;
    if (
      isDragging &&
      (animation === "mimical" || animation === "none") &&
      readerMode !== "scroll"
    ) {
      isDragging = false;
      // animation 为 none 时 mouseUpHandler 未安装，防御性调用避免
      // TypeError 中断 touchend 的后续 tap 分类
      render.mouseUpHandler?.(event);
      if (revertDirection) {
        if (
          touchEndX > (window.innerWidth / 4) * 1 &&
          touchEndX - touchStartX > 0
        ) {
          render.next();
          isDragging = false;
        } else if (
          touchEndX < (window.innerWidth / 4) * 3 &&
          touchEndX - touchStartX < 0
        ) {
          render.prev();
          isDragging = false;
        }
      } else if (
        touchEndX < (window.innerWidth / 4) * 3 &&
        touchEndX - touchStartX < 0
      ) {
        render.next();
        isDragging = false;
      } else if (
        touchEndX > (window.innerWidth / 4) * 1 &&
        touchEndX - touchStartX > 0
      ) {
        render.prev();
        isDragging = false;
      }
      setTimeout(() => {
        let bookDiv = document.getElementById("book");
        if (bookDiv) {
          bookDiv.style.display = "none";
        }
      }, 400);

      return;
    }
    // Replace the scrollTo implementation with this optimized version
    if (isDragging && animation === "sliding" && readerMode !== "scroll") {
      const dragPercentage = Math.abs(distX) / window.innerWidth;
      const dragThreshold = 0.1; // Only 10% drag needed to change page
      const dragToPrev = revertDirection ? distX < 0 : distX > 0;
      const dragToNext = revertDirection ? distX > 0 : distX < 0;

      if (dragToPrev && dragPercentage > dragThreshold) {
        slideAnimateTo("left", format, doc, outerDoc, element, render, gap);
      } else if (dragToNext && dragPercentage > dragThreshold) {
        slideAnimateTo("right", format, doc, outerDoc, element, render, gap);
      } else {
        // Stay on current page
        slideAnimateTo("stay", format, doc, outerDoc, element, render, gap);
      }

      return;
    }
    const selectedText = iWin.getSelection().toString().trim();

    if (selectedText) {
      await postSelectText();
      pollSelection();
      return;
    }
    if (!selectedText) {
      selectionAutoTurn?.onSelectionCleared();
    }
    if (timeDiff > timeThreshold) {
      const target: any = event.target;
      if (!target) return;
      let linkElement = findLinkElement(target);
      if (linkElement) {
        return;
      }
      // 与 Android 端一致：按住图片滚动（scroll 上下滑动、翻页拖动）时位移明显，
      // 松手不应触发查看图片
      if (
        Math.abs(distX) < swipeThreshold &&
        Math.abs(distY) < swipeThreshold
      ) {
        if (target.tagName === "IMG" || target.tagName === "image") {
          const imgSrc = target.src || target.getAttribute("xlink:href");
          //blob to base64
          if (imgSrc.startsWith("blob:")) {
            blobUrlToBase64(imgSrc).then((base64) => {
              window.ReactNativeWebView.postMessage(
                JSON.stringify({ event: "view-image", imgSrc: base64 })
              );
            });
          }
          return;
        }
      }
    }
    if (
      timeDiff < timeThreshold &&
      Math.abs(distX) < swipeThreshold &&
      Math.abs(distY) < swipeThreshold
    ) {
      if (pendingFootnoteLink) {
        const link = pendingFootnoteLink;
        pendingFootnoteLink = null;
        // iOS 点偏时 click 会落到正文上，不会触发链接的 click 处理；
        // 这里直接按脚注链接处理，并跳过下面的翻页/菜单网格分发。
        await preventLinkNavigation(
          {
            target: link,
            preventDefault: () => event.preventDefault(),
            stopPropagation: () => event.stopPropagation(),
          },
          doc,
          render
        );
        return;
      }
      const width = document.documentElement.clientWidth;
      const height = document.documentElement.clientHeight;
      let normalizedX = Math.min(Math.max(touchEndX, 0), width);
      let normalizedY = Math.min(Math.max(touchEndY, 0), height);

      if (isPaginatedFormat(format) && readerMode === "double") {
        let target: any = event.target;
        let ownerDoc = target.ownerDocument;
        let targetIframe = ownerDoc?.defaultView?.frameElement;
        let id = targetIframe?.getAttribute("id") || "";
        let chapterDocIndex = id ? parseInt(id.split("-").reverse()[0]) : 0;
        const isRightHalf = revertDirection
          ? chapterDocIndex % 2 === 0
          : chapterDocIndex % 2 === 1;
        if (isRightHalf) {
          normalizedX = normalizedX + width / 2;
        }
      }

      // For pagination mode: keep original 3x3 grid
      const cellWidth = width / 3;
      const cellHeight = height / 3;
      const col = Math.min(Math.floor(normalizedX / cellWidth), 2);
      const row = Math.min(Math.floor(normalizedY / cellHeight), 2);
      let result = getTouchAction(col, row, touchControlRules, revertDirection);
      // 段落/速读/阅读尺模式下点击直接推进，优先于滑动翻页动画
      if (
        render.isParagraphMode === "yes" ||
        render.isSpeedReading === "yes" ||
        render.isReadingRuler === "yes"
      ) {
        if (result === "right") {
          render.next();
          return;
        } else if (result === "left") {
          render.prev();
          return;
        }
      }
      if (animation === "sliding" && readerMode !== "scroll") {
        if (result === "right") {
          slideAnimateTo("right", format, doc, outerDoc, element, render, gap);
          return;
        } else if (result === "left") {
          slideAnimateTo("left", format, doc, outerDoc, element, render, gap);
          return;
        }
      }
      window.ReactNativeWebView.postMessage(JSON.stringify({ event: result }));
    } else if (
      Math.abs(distX) >= swipeThreshold ||
      Math.abs(distY) >= swipeThreshold
    ) {
      window.ReactNativeWebView.postMessage(
        JSON.stringify({
          event: "swipe",
        })
      );
      if (
        readerMode === "scroll" &&
        Math.abs(
          element.scrollHeight - element.scrollTop - element.clientHeight
        ) < 10
      ) {
        window.ReactNativeWebView.postMessage(
          JSON.stringify({ event: "scroll-bottom" })
        );
      }
      if (readerMode === "scroll" && element.scrollTop === 0) {
        window.ReactNativeWebView.postMessage(
          JSON.stringify({ event: "scroll-top" })
        );
      }
    }
  };
  let onTouchStart = function (event) {
    pendingFootnoteLink = null;
    const target = event.target;
    if (!target) return;

    const linkElement = findLinkElement(target);
    if (linkElement) {
      return;
    }
    if (event.touches.length > 1) {
      pinchZoomed = true;
    }
    //// 注释掉解决无法双指缩放pdf的问题
    // if (event.touches.length > 1) {
    //   event.preventDefault();
    // }
    const touch = event.touches[0];
    touchStartTime = Date.now();
    touchStartX = touch.screenX;
    touchStartY = touch.screenY;
    if (event.touches.length === 1) {
      pendingFootnoteLink = findNearbyFootnoteLink(
        doc,
        touch.clientX,
        touch.clientY
      );
    }
  };
  let lastTouchX = 0;

  let onTouchMove = function (event) {
    const selectedText = iWin.getSelection().toString().trim();

    if (selectedText) {
      const touch = event.touches[0];
      selectionAutoTurn?.onTouchMove(touch.clientX, touch.clientY);
      return;
    }

    // Skip handling if not dragging yet and still determining direction
    if (!isDragging && Math.abs(event.touches[0].screenX - touchStartX) <= 10) {
      return;
    }
    if (window.visualViewport.scale > 1 && isPaginatedFormat(format)) {
      return;
    }
    if (readerMode !== "scroll") {
      event.preventDefault();
    }

    const touch = event.touches[0];
    const touchCurrentX = touch.screenX;
    const touchCurrentY = touch.screenY;

    // Calculate distance moved
    const distX = touchCurrentX - touchStartX;
    const distY = touchCurrentY - touchStartY;

    // Only start dragging if horizontal movement is greater than vertical
    if (
      !isDragging &&
      Math.abs(distX) > Math.abs(distY) &&
      Math.abs(distX) > 10
    ) {
      isDragging = true;
      lastTouchX = touchCurrentX;

      if (animation === "mimical" && readerMode !== "scroll") {
        window.isSwiping = true;
        let bookDiv = document.getElementById("book");
        if (bookDiv) {
          bookDiv.style.display = "block";
          render.mouseDownHandler(event);
        }
      }
      return;
    }
    if (isDragging && animation === "mimical" && readerMode !== "scroll") {
      render.mouseMoveHandler(event);
    }
    // If we're in dragging mode, apply direct transform for better performance
    if (isDragging && animation === "sliding" && readerMode !== "scroll") {
      window.isSwiping = true;
      let tempDoc = isPaginatedFormat(format) ? outerDoc : doc;
      // Calculate the delta since last move event
      const deltaX = touchCurrentX - lastTouchX;

      // Use transform instead of scrollBy for smoother rendering
      const currentScrollLeft = tempDoc.body.scrollLeft;
      tempDoc.body.scrollLeft = currentScrollLeft - deltaX;

      // Update last position
      lastTouchX = touchCurrentX;

      // Request animation frame for smoother updates (optional)
      requestAnimationFrame(() => {
        // Additional visual feedback can be added here
      });
    }
  };

  // Add passive: false to ensure preventDefault works
  doc.addEventListener("touchend", onTouchEnd, { passive: false });
  doc.addEventListener("touchstart", onTouchStart, { passive: false });
  doc.addEventListener("touchmove", onTouchMove, { passive: false });
  // 拖拽被外层手势系统（如 RN GestureDetector）接管时 WebView 收到的是
  // touchcancel 而非 touchend；若不重置拖拽状态，isDragging 会一直残留，
  // 后续所有 touchend 都被劫持进翻页分支，tap 分类（左右翻页/中央菜单）失效
  doc.addEventListener(
    "touchcancel",
    () => {
      isDragging = false;
      pinchZoomed = false;
      pendingFootnoteLink = null;
    },
    { passive: false }
  );
  doc.addEventListener(
    "pointermove",
    (event) => {
      if (!iWin.getSelection().toString().trim()) return;
      selectionAutoTurn?.onTouchMove(event.clientX, event.clientY);
    },
    { passive: true }
  );
  // Add this with the other event listeners
  doc.addEventListener(
    "click",
    (event) => {
      preventLinkNavigation(event, doc, render);
    },
    true
  ); // Use capturing phase

  doc.body.oncontextmenu = function (event) {
    event.preventDefault();
    event.stopPropagation();
    return false;
  };
  doc.addEventListener(
    "selectstart",
    () => {
      if (readerMode === "scroll") return;
      selectionAutoTurn?.onSelectStart();
    },
    false
  );
  let lastSelectionChangeTime = 0;
  const SELECTION_THROTTLE_DELAY = 3000; // 3秒
  doc.addEventListener(
    "selectionchange",
    (event) => {
      const selectedText = iWin.getSelection().toString().trim();
      if (!selectedText) {
        if (selectionPollTimer) {
          clearInterval(selectionPollTimer);
          selectionPollTimer = null;
        }
        selectionAutoTurn?.onSelectionCleared();
        return;
      }
      selectionAutoTurn?.onSelectionChange();
      const now = Date.now();

      // 检查是否超过3秒间隔
      if (now - lastSelectionChangeTime >= SELECTION_THROTTLE_DELAY) {
        // 更新最后触发时间
        lastSelectionChangeTime = now;

        // 执行原有逻辑
        window.ReactNativeWebView.postMessage(
          JSON.stringify({ event: "selection-change" })
        );
      }
    },
    { passive: false }
  );
};
