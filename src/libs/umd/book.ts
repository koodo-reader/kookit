import { parseUmd, type UmdChapterRaw, type UmdImageRaw, type UmdParsed } from "./parser";

/** 混排型 UMD（type 3）在正文之外追加的插图章节标题 */
export const UMD_IMAGE_SECTION_LABEL = "插图";

const escapeHtml = (text: string): string =>
  text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");

/** 去掉空白与常见标点，用于判断「正文首行是不是章节标题」 */
const normalizeTitle = (value: string): string =>
  (value || "")
    .replace(/[\s\u3000]+/g, "")
    .replace(/[《》〈〉「」『』【】()（）\[\]{}"'“”‘’、，,。.:：;；!！?？~～\-—_·…]/g, "");

const findTitleLine = (lines: string[], title: string): number => {
  const key = normalizeTitle(title);
  if (!key) return -1;
  const limit = Math.min(lines.length, 5);
  for (let index = 0; index < limit; index++) {
    if (normalizeTitle(lines[index]) === key) return index;
  }
  return -1;
};

/**
 * 生成单章 HTML：与 TXT 管线保持同一结构（h1 + 逐行 p + 空行占位），
 * 这样缩进、段距、分页、搜索、选中、标注等全部复用现有逻辑。
 * 行首空白按原文保留，不做 trim。
 */
export const buildTextChapterHtml = (
  title: string,
  content: string
): string => {
  const lines = (content || "").split("\n");
  const titleLine = findTitleLine(lines, title);
  const parts: string[] = [];
  if (title || titleLine > -1) {
    parts.push(`<h1>${escapeHtml(title || lines[titleLine])}</h1>`);
  }
  for (let index = 0; index < lines.length; index++) {
    if (index === titleLine) continue;
    const line = lines[index];
    parts.push(
      line.trim() === "" ? `<p class="hide"></p>` : `<p>${escapeHtml(line)}</p>`
    );
  }
  return parts.join("");
};

const toBase64 = (bytes: Uint8Array): string => {
  let binary = "";
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode.apply(
      null,
      bytes.subarray(offset, offset + chunkSize) as any
    );
  }
  return btoa(binary);
};

export const buildImageChapterHtml = (image: UmdImageRaw): string => {
  const source = `data:${image.mime};base64,${toBase64(image.bytes)}`;
  return `<div class="umd-image-page"><img src="${source}" alt=""/></div>`;
};

export const buildGalleryHtml = (images: UmdImageRaw[]): string =>
  images.map((image) => buildImageChapterHtml(image)).join("");

/**
 * 按图片文件头尺寸取"最常见宽高比"，转成固定版式的 viewport。
 * 命中后 FixedLayoutRender 无需再解码前几页图片去采样。
 */
const getCommonViewport = (images: UmdImageRaw[]) => {
  const ratios = images
    .filter((image) => image.width && image.height)
    .map(
      (image) =>
        Math.round(((image.width as number) / (image.height as number)) * 1000) /
        1000
    )
    .filter((ratio) => ratio > 0);
  if (!ratios.length) return null;
  const frequency = new Map<number, number>();
  for (const ratio of ratios) {
    frequency.set(ratio, (frequency.get(ratio) || 0) + 1);
  }
  let best = ratios[0];
  let bestCount = 0;
  frequency.forEach((count, ratio) => {
    if (count > bestCount) {
      bestCount = count;
      best = ratio;
    }
  });
  return { width: Math.round(best * 1000), height: 1000 };
};

const makeBookTitle = (parsed: UmdParsed): string =>
  (parsed.title || "").trim();

const buildImageLabel = (titles: string[], index: number): string =>
  (titles[index] || "").trim() || `第${index + 1}页`;

/**
 * 把解析结果包装成 GeneralParser / GeneralRender 认识的 book 对象。
 * 章节 HTML 只在首次 load() 时生成并缓存 Blob URL，卸载时回收。
 */
export const makeUmdBook = async (buffer: ArrayBuffer | Uint8Array) => {
  const parsed = parseUmd(buffer);
  const labels: string[] = [];
  const sections: any[] = [];
  const book: any = {};

  const pushSection = (label: string, size: number, build: () => string) => {
    const index = sections.length;
    let url = "";
    sections.push({
      id: String(index),
      href: String(index),
      linear: "yes",
      size: Math.max(1, size),
      load: () => {
        if (!url) {
          url = URL.createObjectURL(
            new Blob([build()], { type: "text/html" })
          );
        }
        return url;
      },
      unload: () => {
        if (url) {
          URL.revokeObjectURL(url);
          url = "";
        }
      },
    });
    labels.push(label);
  };

  // 纯图片/漫画型：有图片，且（类型标为图片，或没有任何实际正文）。
  // 这类书用固定版式逐页渲染（FixedLayoutRender），其余保持可重排。
  const hasText = parsed.chapters.some(
    (chapter: UmdChapterRaw) => chapter.text.trim() !== ""
  );
  const imageOnly =
    parsed.images.length > 0 &&
    (parsed.rawType === 2 || (parsed.rawType !== 1 && !hasText));
  const isComic = imageOnly;

  if (isComic) {
    // 图片型 UMD：一图一节，便于逐页翻动。标题数与图片数一致时才按标题命名，
    // 否则标题更可能是章节名，用页码避免错位
    const imageTitles =
      parsed.titles.length === parsed.images.length ? parsed.titles : [];
    parsed.images.forEach((image, index) => {
      pushSection(buildImageLabel(imageTitles, index), 1, () =>
        buildImageChapterHtml(image)
      );
    });
  } else {
    parsed.chapters.forEach((chapter: UmdChapterRaw, index) => {
      pushSection(
        chapter.title || String(index + 1),
        chapter.text.length + 1,
        () => buildTextChapterHtml(chapter.title, chapter.text)
      );
    });
    if (parsed.images.length) {
      // 混排型：正文之后追加插图章节，避免丢失图片数据；
      // 图片较多时按固定数量分段，防止单章 HTML 过大渲染卡死
      const galleryChunk = 20;
      for (let start = 0; start < parsed.images.length; start += galleryChunk) {
        const images = parsed.images.slice(start, start + galleryChunk);
        const page = Math.floor(start / galleryChunk) + 1;
        const label =
          parsed.images.length <= galleryChunk
            ? UMD_IMAGE_SECTION_LABEL
            : `${UMD_IMAGE_SECTION_LABEL} ${page}`;
        pushSection(label, 1, () => buildGalleryHtml(images));
      }
    }
  }

  if (!sections.length) {
    throw Object.assign(new Error("UMD 中没有可显示的正文或图片"), {
      code: "UMD_NO_CHAPTERS",
    });
  }

  book.metadata = {
    title: makeBookTitle(parsed),
    author: parsed.author || "",
    publisher: parsed.publisher || "",
    description: "",
    published: parsed.published || "",
    language: "zh",
    subject: parsed.category || "",
    rights: parsed.retailer || "",
    identifier: "",
    layout: "",
  };
  book.getCover = () => {
    if (!parsed.cover) return "";
    return new Blob([parsed.cover.bytes], { type: parsed.cover.mime });
  };
  book.sections = sections;
  book.toc = sections.map((section, index) => ({
    label: labels[index],
    href: section.href,
    subitems: [],
  }));
  // 图片型 UMD 走固定版式（按页渲染），文本型保持可重排
  book.metadata.layout = imageOnly ? "pre-paginated" : "";
  book.rendition = {
    layout: imageOnly ? "pre-paginated" : "reflowable",
  };
  const viewport = imageOnly ? getCommonViewport(parsed.images) : null;
  if (viewport) {
    book.rendition.viewport = viewport;
  }
  const findIndex = (href: string) => {
    const index = parseInt(String(href || "").split("#")[0], 10);
    return Number.isFinite(index) && index >= 0 && index < sections.length
      ? index
      : 0;
  };
  book.resolveHref = (href: string) => ({ index: findIndex(href) });
  book.resolveHrefIndex = (href: string) => ({ index: findIndex(href) });
  book.splitTOCHref = (href: string) => [href, null];
  book.getTOCFragment = (doc: Document) => doc.documentElement;
  return book;
};
