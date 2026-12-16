import { inflateSync, unzlibSync } from "fflate";

/**
 * UMD（Universal Mobile Document / 掌上书院）电子书解析。
 *
 * 文件布局（全部小端）：
 *   魔数   4 字节  89 9B 9A DE
 *   功能块 '#'  0x23 | u16 类型 | u8 标志 | u8 块总长 | 载荷（块总长 - 5）
 *   数据块 '$'  0x24 | u32 数据 id | u32 块总长（含 9 字节头）| 载荷
 *
 * 解析约定：
 * - 功能块载荷里的 u32 是指向「数据块 id」的指针（封面、章节偏移、章节标题、正文索引）；
 * - 正文分块的归属以「正文索引」列出的 id 为准，但拼接顺序必须用文件里的物理顺序
 *   （索引顺序可能被写入器反转）；
 * - 章节偏移是解压后 UTF-16LE 正文字节流里的绝对偏移，字符下标 = 偏移 / 2
 *   （UTF-16LE 每 2 字节恰好对应 1 个 JS 字符串码元，代理对天然不会被切断）；
 * - 正文用 U+2029 作段落分隔符，需要还原成 \n；
 * - 部分写入器把段首缩进写成私用区码位（如 U+E5E5），需要还原成全角空格；
 * - 文件类型 1 = 文字，2 = 图片（漫画），3 = 混排；图片数据挂在 0x0E / 0x0F 功能块下。
 */

export const UMD_MAGIC = 0xde9a9b89;

const FUNC = {
  VERSION: 0x01,
  TITLE: 0x02,
  AUTHOR: 0x03,
  YEAR: 0x04,
  MONTH: 0x05,
  DAY: 0x06,
  CATEGORY: 0x07,
  PUBLISHER: 0x08,
  RETAILER: 0x09,
  CONTENT_ID: 0x0a,
  CONTENT_LENGTH: 0x0b,
  END: 0x0c,
  IMAGE: 0x0e,
  MIXED_IMAGE: 0x0f,
  CONTENT_INDEX: 0x81,
  COVER: 0x82,
  CHAPTER_OFFSETS: 0x83,
  CHAPTER_TITLES: 0x84,
  PAGE_OFFSETS: 0x87,
  CDS_KEY: 0xf0,
  LICENSE: 0xf1,
} as const;

const FUNC_MARK = 0x23;
const DATA_MARK = 0x24;
const FUNC_HEADER_SIZE = 5;
const DATA_HEADER_SIZE = 9;

/** 分块终结/授权类功能块不会改变后续数据块的归属 */
const OWNER_KEEP_SET = new Set<number>([
  FUNC.CONTENT_ID,
  FUNC.CDS_KEY,
  FUNC.LICENSE,
]);

export const UMD_LIMITS = {
  file: 128 * 1024 * 1024,
  text: 64 * 1024 * 1024,
  cover: 8 * 1024 * 1024,
  padding: 32 * 1024,
  chapters: 20000,
  images: 20000,
  records: 100000,
} as const;

export type UmdErrorCode =
  | "UMD_INVALID_FILE"
  | "UMD_TOO_LARGE"
  | "UMD_TOO_MANY_RECORDS"
  | "UMD_INFLATE_FAILED"
  | "UMD_CONTENT_TOO_LARGE"
  | "UMD_NO_CHAPTERS";

export interface UmdImageRaw {
  bytes: Uint8Array;
  mime: string;
  width?: number;
  height?: number;
}

export interface UmdChapterRaw {
  title: string;
  text: string;
}

export interface UmdParsed {
  title: string;
  author: string;
  publisher: string;
  category: string;
  retailer: string;
  published: string;
  rawType: number;
  titles: string[];
  chapters: UmdChapterRaw[];
  images: UmdImageRaw[];
  cover?: UmdImageRaw;
  warnings: string[];
}

interface UmdFuncRecord {
  type: number;
  flag: number;
  payload: Uint8Array;
}

interface UmdDataRecord {
  id: number;
  owner: number;
  bytes: Uint8Array;
}

const umdError = (code: UmdErrorCode, message: string) =>
  Object.assign(new Error(message), { code });

let utf16Decoder: TextDecoder | null = null;
try {
  utf16Decoder = new TextDecoder("utf-16le");
} catch (error) {
  // React Native / Hermes 只支持 utf-8，退回到手写解码
  utf16Decoder = null;
}

const decodeUtf16 = (bytes: Uint8Array): string => {
  if (!bytes.length) return "";
  if (utf16Decoder) return utf16Decoder.decode(bytes);
  let output = "";
  const units: number[] = [];
  for (let offset = 0; offset + 1 < bytes.length; offset += 2) {
    units.push(bytes[offset] | (bytes[offset + 1] << 8));
    if (units.length >= 4096) {
      output += String.fromCharCode.apply(null, units as any);
      units.length = 0;
    }
  }
  if (units.length) output += String.fromCharCode.apply(null, units as any);
  return output;
};

const readUint32 = (bytes: Uint8Array | undefined, offset: number): number => {
  if (!bytes || bytes.length < offset + 4) return 0;
  return (
    (bytes[offset] |
      (bytes[offset + 1] << 8) |
      (bytes[offset + 2] << 16) |
      (bytes[offset + 3] << 24)) >>>
    0
  );
};

const readUint32List = (bytes: Uint8Array | undefined): number[] => {
  if (!bytes) return [];
  const list: number[] = [];
  const count = Math.floor(bytes.length / 4);
  for (let index = 0; index < count; index++) {
    list.push(readUint32(bytes, index * 4));
  }
  return list;
};

const decodeText = (bytes: Uint8Array): string =>
  decodeUtf16(bytes).replace(/\u0000+$/g, "").trim();

const detectImageMime = (bytes: Uint8Array): string => {
  if (!bytes || !bytes.length) return "";
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    return "image/png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    bytes.length >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46
  ) {
    return "image/gif";
  }
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) {
    return "image/bmp";
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  return "";
};

const readUint16BE = (bytes: Uint8Array, offset: number): number =>
  (bytes[offset] << 8) | bytes[offset + 1];

const readUint32BE = (bytes: Uint8Array, offset: number): number =>
  ((bytes[offset] << 24) |
    (bytes[offset + 1] << 16) |
    (bytes[offset + 2] << 8) |
    bytes[offset + 3]) >>>
  0;

const readJpegSize = (
  bytes: Uint8Array
): { width: number; height: number } | null => {
  let offset = 2;
  while (offset + 9 <= bytes.length) {
    if (bytes[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    const marker = bytes[offset + 1];
    // 填空/重启标记没有长度字段
    if (
      marker === 0x01 ||
      marker === 0xd8 ||
      (marker >= 0xd0 && marker <= 0xd7)
    ) {
      offset += 2;
      continue;
    }
    const segmentLength = readUint16BE(bytes, offset + 2);
    if (segmentLength < 2) return null;
    // SOF0..SOF15（排除 DHT/JPG/DAC）后面紧跟高度与宽度
    if (
      marker >= 0xc0 &&
      marker <= 0xcf &&
      marker !== 0xc4 &&
      marker !== 0xc8 &&
      marker !== 0xcc
    ) {
      const height = readUint16BE(bytes, offset + 5);
      const width = readUint16BE(bytes, offset + 7);
      return width && height ? { width, height } : null;
    }
    offset += 2 + segmentLength;
  }
  return null;
};

/** 从图片文件头读取像素尺寸（不解码整张图），用于固定版式页面的宽高比 */
export const readImageSize = (
  bytes: Uint8Array
): { width: number; height: number } | null => {
  const mime = detectImageMime(bytes);
  try {
    if (mime === "image/png" && bytes.length >= 24) {
      if (bytes[12] !== 0x49 || bytes[13] !== 0x48) return null; // IHDR
      const width = readUint32BE(bytes, 16);
      const height = readUint32BE(bytes, 20);
      return width && height ? { width, height } : null;
    }
    if (mime === "image/jpeg") {
      return readJpegSize(bytes);
    }
    if (mime === "image/gif" && bytes.length >= 10) {
      const width = bytes[6] | (bytes[7] << 8);
      const height = bytes[8] | (bytes[9] << 8);
      return width && height ? { width, height } : null;
    }
    if (mime === "image/bmp" && bytes.length >= 26) {
      const width = readUint32(bytes, 18);
      const height = Math.abs(readUint32(bytes, 22));
      return width && height ? { width, height } : null;
    }
    if (mime === "image/webp" && bytes.length >= 30) {
      // RIFF....WEBP + 子块类型
      if (bytes[12] === 0x56 && bytes[13] === 0x50 && bytes[14] === 0x38) {
        if (bytes[15] === 0x58) {
          // VP8X
          const width = 1 + (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16));
          const height = 1 + (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16));
          return width && height ? { width, height } : null;
        }
        if (bytes[15] === 0x4c) {
          // VP8L
          const bits =
            (bytes[21] |
              (bytes[22] << 8) |
              (bytes[23] << 16) |
              (bytes[24] << 24)) >>>
            0;
          const width = (bits & 0x3fff) + 1;
          const height = ((bits >> 14) & 0x3fff) + 1;
          return width && height ? { width, height } : null;
        }
        if (bytes[15] === 0x20) {
          // VP8（有损）
          if (bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a) {
            const width = (bytes[26] | (bytes[27] << 8)) & 0x3fff;
            const height = (bytes[28] | (bytes[29] << 8)) & 0x3fff;
            return width && height ? { width, height } : null;
          }
        }
      }
    }
  } catch (error) {
    return null;
  }
  return null;
};

const scanRecords = (bytes: Uint8Array) => {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const funcRecords: UmdFuncRecord[] = [];
  const dataRecords: UmdDataRecord[] = [];
  let offset = 4;
  let owner = 0;
  let records = 0;

  while (offset + FUNC_HEADER_SIZE <= bytes.length) {
    if (records++ > UMD_LIMITS.records) {
      throw umdError("UMD_TOO_MANY_RECORDS", "UMD 记录数量异常");
    }
    const marker = bytes[offset];
    if (marker === FUNC_MARK) {
      const type = view.getUint16(offset + 1, true);
      const flag = bytes[offset + 3];
      const total = bytes[offset + 4];
      if (total < FUNC_HEADER_SIZE || offset + total > bytes.length) break;
      funcRecords.push({
        type,
        flag,
        payload: bytes.subarray(offset + FUNC_HEADER_SIZE, offset + total),
      });
      offset += total;
      if (!OWNER_KEEP_SET.has(type)) owner = type;
      continue;
    }
    if (marker === DATA_MARK) {
      if (offset + DATA_HEADER_SIZE > bytes.length) break;
      const id = view.getUint32(offset + 1, true);
      const total = view.getUint32(offset + 5, true);
      if (total < DATA_HEADER_SIZE || offset + total > bytes.length) break;
      dataRecords.push({
        id,
        owner,
        bytes: bytes.subarray(offset + DATA_HEADER_SIZE, offset + total),
      });
      offset += total;
      continue;
    }
    // 未知标记：按宽容策略停止扫描，用已解析到的内容组装
    break;
  }

  return { funcRecords, dataRecords };
};

const inflateBlock = (bytes: Uint8Array): Uint8Array | null => {
  try {
    return unzlibSync(bytes);
  } catch (error) {
    // 少数写入器用裸 deflate，再试一次
    try {
      return inflateSync(bytes);
    } catch (inflationError) {
      return null;
    }
  }
};

const joinBytes = (pieces: Uint8Array[], total: number): Uint8Array => {
  const output = new Uint8Array(total);
  let offset = 0;
  for (const piece of pieces) {
    output.set(piece, offset);
    offset += piece.length;
  }
  return output;
};

const readTitleTable = (bytes: Uint8Array | undefined): string[] => {
  const titles: string[] = [];
  if (!bytes) return titles;
  let offset = 0;
  while (offset < bytes.length && titles.length < UMD_LIMITS.chapters) {
    const length = bytes[offset];
    offset += 1;
    if (offset + length > bytes.length) break;
    titles.push(decodeText(bytes.subarray(offset, offset + length)));
    offset += length;
  }
  return titles;
};

const PRIVATE_USE = /[\uE000-\uF8FF]/;
const LEADING_PRIVATE_USE = /^[\uE000-\uF8FF]+/;
const isPrivateUse = (code: number): boolean => code >= 0xe000 && code <= 0xf8ff;

/**
 * 部分 UMD 写入器把段首缩进写成了私用区码位（实测常见 U+E5E5，应为两个全角空格），
 * 这类码位没有标准字形，阅读器只能显示成「方框」。
 * 只还原「几乎仅出现在段首」的私用区字符，正文中间的私用区字形保持原样。
 */
const restorePrivateIndent = (text: string): string => {
  if (!PRIVATE_USE.test(text)) return text;
  const lines = text.split("\n");
  const total = new Map<number, number>();
  const atLineStart = new Map<number, number>();
  const count = (map: Map<number, number>, code: number) =>
    map.set(code, (map.get(code) || 0) + 1);

  for (const line of lines) {
    for (let index = 0; index < line.length; index++) {
      const code = line.charCodeAt(index);
      if (isPrivateUse(code)) count(total, code);
    }
    const indent = LEADING_PRIVATE_USE.exec(line);
    if (indent) {
      for (let index = 0; index < indent[0].length; index++) {
        count(atLineStart, indent[0].charCodeAt(index));
      }
    }
  }

  const indentChars = new Set<number>();
  total.forEach((occurrences, code) => {
    const leading = atLineStart.get(code) || 0;
    if (leading > 0 && leading >= occurrences * 0.9) indentChars.add(code);
  });
  if (!indentChars.size) return text;

  return lines
    .map((line) =>
      line.replace(LEADING_PRIVATE_USE, (run) => {
        for (let index = 0; index < run.length; index++) {
          if (!indentChars.has(run.charCodeAt(index))) return run;
        }
        return "\u3000".repeat(run.length);
      })
    )
    .join("\n");
};

const normalizeText = (text: string): string =>
  restorePrivateIndent(
    text
      .replace(/\u2029/g, "\n")
      .replace(/\r\n?/g, "\n")
      .replace(/\u0000+$/g, "")
  );

const withImageSize = (bytes: Uint8Array, mime: string): UmdImageRaw => {
  const size = readImageSize(bytes);
  return size ? { bytes, mime, width: size.width, height: size.height } : { bytes, mime };
};

export const parseUmd = (input: ArrayBuffer | Uint8Array): UmdParsed => {
  const buffer =
    input instanceof Uint8Array
      ? input
      : new Uint8Array(input as ArrayBuffer);

  if (buffer.byteLength > UMD_LIMITS.file) {
    throw umdError("UMD_TOO_LARGE", "UMD 文件超过 128 MiB");
  }
  if (buffer.byteLength < 8) {
    throw umdError("UMD_INVALID_FILE", "UMD 文件不完整");
  }
  if (readUint32(buffer, 0) !== UMD_MAGIC) {
    throw umdError("UMD_INVALID_FILE", "不是有效的 UMD 电子书文件");
  }

  const { funcRecords, dataRecords } = scanRecords(buffer);
  const dataById = new Map<number, UmdDataRecord>();
  for (const record of dataRecords) {
    if (!dataById.has(record.id)) dataById.set(record.id, record);
  }

  const warnings: string[] = [];
  const pointers = new Map<number, number>();
  const metadata = {
    title: "",
    author: "",
    publisher: "",
    category: "",
    retailer: "",
    year: "",
    month: "",
    day: "",
  };
  let rawType = 0;
  let hasVersion = false;
  let contentLength = 0;
  let coverId = -1;

  for (const record of funcRecords) {
    switch (record.type) {
      case FUNC.VERSION:
        if (!hasVersion) {
          rawType = record.payload[0] || 0;
          hasVersion = true;
        }
        break;
      case FUNC.TITLE:
        metadata.title = decodeText(record.payload);
        break;
      case FUNC.AUTHOR:
        metadata.author = decodeText(record.payload);
        break;
      case FUNC.YEAR:
        metadata.year = decodeText(record.payload);
        break;
      case FUNC.MONTH:
        metadata.month = decodeText(record.payload);
        break;
      case FUNC.DAY:
        metadata.day = decodeText(record.payload);
        break;
      case FUNC.CATEGORY:
        metadata.category = decodeText(record.payload);
        break;
      case FUNC.PUBLISHER:
        metadata.publisher = decodeText(record.payload);
        break;
      case FUNC.RETAILER:
        metadata.retailer = decodeText(record.payload);
        break;
      case FUNC.CONTENT_LENGTH:
        contentLength = readUint32(record.payload, 0);
        break;
      case FUNC.CONTENT_INDEX:
      case FUNC.CHAPTER_OFFSETS:
      case FUNC.CHAPTER_TITLES:
      case FUNC.PAGE_OFFSETS:
        pointers.set(record.type, readUint32(record.payload, 0));
        break;
      case FUNC.COVER:
        // 封面功能块载荷：[图片类型][数据块 id u32]，类型 1 为 jpg、2 为 png
        if (record.payload.length >= 5 && record.payload[0] !== 0) {
          coverId = readUint32(record.payload, 1);
        }
        break;
      default:
        break;
    }
  }

  const lookupData = (pointerId: number | undefined): Uint8Array | undefined => {
    if (pointerId === undefined) return undefined;
    return dataById.get(pointerId)?.bytes;
  };

  // ---- 正文 ----
  const contentIndex = lookupData(pointers.get(FUNC.CONTENT_INDEX));
  const contentIds = new Set<number>(readUint32List(contentIndex));
  const hasContentIndex = contentIds.size > 0;
  if (!hasContentIndex) {
    const reserved = new Set<number>(pointers.values());
    if (coverId >= 0) reserved.add(coverId);
    for (const record of dataRecords) {
      if (
        (record.owner === FUNC.CHAPTER_TITLES ||
          record.owner === FUNC.CONTENT_INDEX) &&
        !reserved.has(record.id) &&
        !detectImageMime(record.bytes)
      ) {
        contentIds.add(record.id);
      }
    }
    if (contentIds.size) {
      warnings.push("缺少正文块索引，已按文件顺序回退解析");
    }
  }

  const limit = Math.min(
    UMD_LIMITS.text,
    contentLength > 0 ? contentLength + UMD_LIMITS.padding : UMD_LIMITS.text
  );
  const pieces: Uint8Array[] = [];
  const inflatedIds = new Set<number>();
  let inflatedLength = 0;
  for (const record of dataRecords) {
    if (!contentIds.has(record.id) || inflatedIds.has(record.id)) continue;
    inflatedIds.add(record.id);
    const piece = inflateBlock(record.bytes);
    if (!piece) {
      if (hasContentIndex) {
        throw umdError("UMD_INFLATE_FAILED", "UMD 正文解压失败");
      }
      warnings.push("已跳过无法解压的 UMD 正文数据块");
      continue;
    }
    inflatedLength += piece.length;
    if (inflatedLength > limit) {
      throw umdError("UMD_CONTENT_TOO_LARGE", "UMD 正文解压后超过大小上限");
    }
    pieces.push(piece);
  }

  const joined = joinBytes(pieces, inflatedLength);
  const usedLength =
    contentLength > 0 && contentLength < joined.length
      ? contentLength
      : joined.length;
  if (contentLength > 0 && contentLength > joined.length && pieces.length) {
    warnings.push("UMD 正文长度小于声明长度，文件可能不完整");
  }
  const rawText = decodeUtf16(joined.subarray(0, usedLength));

  // ---- 章节标题与偏移 ----
  const titles = readTitleTable(lookupData(pointers.get(FUNC.CHAPTER_TITLES)));
  const byteOffsets = readUint32List(lookupData(pointers.get(FUNC.CHAPTER_OFFSETS)));
  const charStarts: number[] = [];
  let lastStart = 0;
  let warnedOddOffset = false;
  for (const byteOffset of byteOffsets) {
    if (byteOffset % 2 !== 0 && !warnedOddOffset) {
      warnedOddOffset = true;
      warnings.push("UMD 章节偏移未按 UTF-16 对齐，已自动修正");
    }
    const start = Math.min(Math.floor(byteOffset / 2), rawText.length);
    lastStart = Math.max(start, lastStart);
    charStarts.push(lastStart);
  }

  const chapters: UmdChapterRaw[] = [];
  if (charStarts.length) {
    const count = Math.min(
      Math.max(titles.length, charStarts.length),
      UMD_LIMITS.chapters
    );
    if (count < Math.max(titles.length, charStarts.length)) {
      warnings.push("UMD 章节数量超过上限，已截断");
    }
    for (let index = 0; index < count; index++) {
      const start = charStarts[index] ?? rawText.length;
      const end = charStarts[index + 1] ?? rawText.length;
      chapters.push({
        title: titles[index] ?? "",
        text: normalizeText(rawText.slice(start, Math.max(start, end))),
      });
    }
  } else {
    const text = normalizeText(rawText);
    if (text.length) {
      if (titles.length > 1) {
        warnings.push("缺少章节偏移表，已合并为单章");
      }
      chapters.push({ title: titles[0] || "", text });
    }
  }

  // ---- 图片 ----
  const images: UmdImageRaw[] = [];
  const reservedIds = new Set<number>(pointers.values());
  if (coverId >= 0) reservedIds.add(coverId);
  for (const record of dataRecords) {
    if (record.owner !== FUNC.IMAGE && record.owner !== FUNC.MIXED_IMAGE) {
      continue;
    }
    if (images.length >= UMD_LIMITS.images) {
      warnings.push("UMD 图片数量超过上限，已截断");
      break;
    }
    const mime = detectImageMime(record.bytes);
    if (!mime) {
      warnings.push("已跳过无法识别的 UMD 图片数据块");
      continue;
    }
    images.push(withImageSize(record.bytes, mime));
  }
  // 部分图片型 UMD 不写 0x0E / 0x0F 功能块，退化为按图片魔数识别未被引用的数据块
  if (!images.length && !chapters.length) {
    for (const record of dataRecords) {
      if (reservedIds.has(record.id) || contentIds.has(record.id)) continue;
      if (images.length >= UMD_LIMITS.images) break;
      const mime = detectImageMime(record.bytes);
      if (mime) images.push(withImageSize(record.bytes, mime));
    }
    if (images.length) {
      warnings.push("UMD 图片缺少功能块标记，已按图片文件头回退识别");
    }
  }

  // ---- 封面 ----
  let cover: UmdImageRaw | undefined;
  if (coverId >= 0) {
    const record = dataById.get(coverId);
    if (!record || !record.bytes.length) {
      warnings.push("UMD 封面数据缺失");
    } else if (record.bytes.length > UMD_LIMITS.cover) {
      warnings.push("UMD 封面超过大小上限，已忽略");
    } else {
      const mime = detectImageMime(record.bytes);
      if (mime) cover = withImageSize(record.bytes, mime);
      else warnings.push("UMD 封面格式无法识别，已忽略");
    }
  }

  if (!hasVersion) {
    rawType =
      chapters.length && images.length
        ? 3
        : images.length
          ? 2
          : chapters.length
            ? 1
            : 0;
  }

  if (!chapters.length && !images.length) {
    throw umdError("UMD_NO_CHAPTERS", "UMD 中没有可显示的正文或图片");
  }

  const published = [metadata.year, metadata.month, metadata.day]
    .filter(Boolean)
    .join("-");

  return {
    title: metadata.title,
    author: metadata.author,
    publisher: metadata.publisher,
    category: metadata.category,
    retailer: metadata.retailer,
    published,
    rawType,
    titles,
    chapters,
    images,
    cover,
    warnings,
  };
};
