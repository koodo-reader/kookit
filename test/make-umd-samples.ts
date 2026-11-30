/**
 * 生成 UMD 样张，供人工验证文本型 / 图片型 UMD 的渲染效果。
 *
 * 用法：yarn samples:umd
 * 产物：test/fixtures/umd/comic.umd（图片型，6 页）
 *       test/fixtures/umd/text.umd （文本型，2 章）
 *
 * 产物已在 .gitignore 中忽略：二进制样张体积不小，且完全可由本脚本
 * 确定性重建，需要时本地跑一次即可。仓库中保留脚本、丢弃产物。
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { deflateSync } from "node:zlib";
import { join } from "node:path";
import { parseUmd, UMD_MAGIC } from "../src/libs/umd/parser";

// esbuild 把本脚本打包成仓库根目录下的 .umd-samples.cjs，__dirname 即仓库根
const OUTPUT_DIR = join(__dirname, "test", "fixtures", "umd");
const COMIC_PAGES = 6;
const PAGE_WIDTH = 720;
const PAGE_HEIGHT = 960;

/* ------------------------------------------------------------------ */
/* UMD 写出（与 test/umd.test.ts 的构造器保持同一字节布局）            */
/* ------------------------------------------------------------------ */

const concat = (...parts: Uint8Array[]): Uint8Array => {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
};

const word = (value: number): Uint8Array => {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value >>> 0, true);
  return out;
};

const utf16 = (text: string): Uint8Array => {
  const out = new Uint8Array(text.length * 2);
  const view = new DataView(out.buffer);
  for (let index = 0; index < text.length; index++) {
    view.setUint16(index * 2, text.charCodeAt(index), true);
  }
  return out;
};

// 功能块：'#' | u16 类型 | u8 标志 | u8 块总长 | 载荷（块总长上限 255）
const func = (type: number, payload: Uint8Array): Uint8Array =>
  concat(
    new Uint8Array([
      0x23,
      type & 0xff,
      (type >> 8) & 0xff,
      0,
      payload.length + 5,
    ]),
    payload
  );

// 数据块：'$' | u32 id | u32 块总长（含 9 字节头）| 载荷
const data = (id: number, payload: Uint8Array): Uint8Array =>
  concat(new Uint8Array([0x24]), word(id), word(payload.length + 9), payload);

// 章/页标题表：每项 1 字节字节长度 + UTF-16LE 内容
const titleTable = (titles: string[]): Uint8Array =>
  concat(
    ...titles.map((title) => {
      const bytes = utf16(title);
      return concat(new Uint8Array([bytes.length]), bytes);
    })
  );

const END_RECORD = func(0x0c, word(0));

/* ------------------------------------------------------------------ */
/* PNG 编码（RGB、无交错、filter 固定为 0），避免引入图像依赖          */
/* ------------------------------------------------------------------ */

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index++) {
    let value = index;
    for (let bit = 0; bit < 8; bit++) {
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
})();

const crc32 = (bytes: Uint8Array): number => {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
};

const chunk = (type: string, payload: Uint8Array): Uint8Array => {
  const out = new Uint8Array(12 + payload.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, payload.length);
  for (let index = 0; index < 4; index++) {
    out[4 + index] = type.charCodeAt(index);
  }
  out.set(payload, 8);
  view.setUint32(8 + payload.length, crc32(out.subarray(4, 8 + payload.length)));
  return out;
};

type Paint = (x: number, y: number) => [number, number, number];

const encodePng = (width: number, height: number, paint: Paint): Uint8Array => {
  const raw = new Uint8Array(height * (1 + width * 3));
  let cursor = 0;
  for (let y = 0; y < height; y++) {
    raw[cursor++] = 0; // filter: none
    for (let x = 0; x < width; x++) {
      const [r, g, b] = paint(x, y);
      raw[cursor++] = r;
      raw[cursor++] = g;
      raw[cursor++] = b;
    }
  }
  const ihdr = new Uint8Array(13);
  const view = new DataView(ihdr.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  ihdr[8] = 8; // 位深
  ihdr[9] = 2; // 颜色类型：truecolor
  const signature = new Uint8Array([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  ]);
  return concat(
    signature,
    chunk("IHDR", ihdr),
    chunk("IDAT", new Uint8Array(deflateSync(Buffer.from(raw)))),
    chunk("IEND", new Uint8Array(0))
  );
};

/* ------------------------------------------------------------------ */
/* 样张：图片型（漫画）                                                */
/* ------------------------------------------------------------------ */

const pagePaint =
  (page: number): Paint =>
  (x, y) => {
    const band = Math.round((PAGE_HEIGHT * (page + 1)) / COMIC_PAGES);
    if (x > 60 && x < PAGE_WIDTH - 60 && y < band) {
      return [245, 245, 245];
    }
    return [40 + page * 24, 90 + page * 12, 150 - page * 10];
  };

const coverPaint: Paint = (x, y) => {
  if ((x + y) % 120 < 12) return [255, 214, 102];
  return x < 24 || y < 24 ? [30, 30, 30] : [58, 110, 165];
};

const buildComicUmd = (): Uint8Array => {
  const pages = Array.from({ length: COMIC_PAGES }, (_, index) =>
    encodePng(PAGE_WIDTH, PAGE_HEIGHT, pagePaint(index))
  );
  const cover = encodePng(360, 480, coverPaint);
  const titles = pages.map((_, index) => `第${index + 1}页`);

  const parts: Uint8Array[] = [
    word(UMD_MAGIC),
    func(0x01, new Uint8Array([2, 0, 0])), // 版本块：type 2 = 图片型
    func(0x02, utf16("UMD 漫画样张")),
    func(0x03, utf16("kookit fixture")),
    func(0x07, utf16("漫画")),
    func(0x04, utf16("2009")),
    func(0x05, utf16("05")),
    func(0x06, utf16("22")),
    func(0x84, word(101)), // 页标题表
    func(0x87, word(102)), // 页偏移（本解析器不依赖，写上更接近真实文件）
    func(0x82, concat(new Uint8Array([1]), word(103))), // 封面：1 = jpg/png
  ];
  parts.push(data(101, titleTable(titles)));
  // 页偏移表：真实 UMD 存压缩前的字节偏移，这里按页序号占位
  parts.push(data(102, concat(...pages.map((_, index) => word(index)))));
  parts.push(data(103, cover));
  // 非图片数据块必须写在 0x0E 之前：其后数据块归属都会被算作图片
  parts.push(func(0x0e, new Uint8Array([1])));
  pages.forEach((page, index) => parts.push(data(300 + index, page)));
  parts.push(END_RECORD);
  return concat(...parts);
};

/* ------------------------------------------------------------------ */
/* 样张：文本型                                                        */
/* ------------------------------------------------------------------ */

const TEXT_CHAPTER_TITLES = ["第一章 起源", "第二章 发展"];
const TEXT_BODY =
  "第一章 起源\n第一章正文\n\n第二章 发展\n第二章正文\n段尾补一句，用于检查换行与缩进。";
const TEXT_CHAPTER_OFFSETS = [
  0,
  utf16(TEXT_BODY.slice(0, TEXT_BODY.indexOf("第二章 发展"))).length,
];
const CONTENT_BLOCK_ID = 200;

const buildTextUmd = (): Uint8Array => {
  const body = utf16(TEXT_BODY);
  const cover = encodePng(360, 480, coverPaint);
  return concat(
    word(UMD_MAGIC),
    func(0x01, new Uint8Array([1, 0, 0])), // type 1 = 文本型
    func(0x02, utf16("UMD 文本样张")),
    func(0x03, utf16("kookit fixture")),
    func(0x04, utf16("2009")),
    func(0x05, utf16("05")),
    func(0x06, utf16("22")),
    func(0x0b, word(body.length)), // 正文解压后总字节数
    func(0x83, word(100)), // 章节偏移表
    func(0x84, word(101)), // 章节标题表
    func(0x81, word(102)), // 正文块索引（104 指向的正文数据块 id）
    func(0x82, concat(new Uint8Array([1]), word(103))), // 封面
    data(100, concat(...TEXT_CHAPTER_OFFSETS.map((offset) => word(offset)))),
    data(101, titleTable(TEXT_CHAPTER_TITLES)),
    data(102, word(CONTENT_BLOCK_ID)),
    data(103, cover),
    // 正文按块 zlib 压缩；真实 UMD 会分多个块，单块对解析器等价
    data(CONTENT_BLOCK_ID, new Uint8Array(deflateSync(Buffer.from(body)))),
    END_RECORD
  );
};

/* ------------------------------------------------------------------ */

const write = (fileName: string, bytes: Uint8Array, summary: string) => {
  const target = join(OUTPUT_DIR, fileName);
  writeFileSync(target, bytes);
  console.log(
    `已生成 ${target}（${(bytes.length / 1024).toFixed(0)} KB，${summary}）`
  );
};

const main = () => {
  mkdirSync(OUTPUT_DIR, { recursive: true });

  const comic = buildComicUmd();
  const comicParsed = parseUmd(comic);
  if (
    comicParsed.rawType !== 2 ||
    comicParsed.images.length !== COMIC_PAGES ||
    comicParsed.images[0].width !== PAGE_WIDTH ||
    comicParsed.images[0].height !== PAGE_HEIGHT
  ) {
    throw new Error(
      `漫画样张自检失败：type=${comicParsed.rawType} images=${comicParsed.images.length} first=${comicParsed.images[0]?.width}x${comicParsed.images[0]?.height}`
    );
  }
  write(
    "comic.umd",
    comic,
    `${COMIC_PAGES} 页图片，标题「${comicParsed.title}」`
  );

  const text = buildTextUmd();
  const textParsed = parseUmd(text);
  if (
    textParsed.rawType !== 1 ||
    textParsed.chapters.length !== TEXT_CHAPTER_TITLES.length ||
    textParsed.chapters.some((chapter) => !chapter.text.trim())
  ) {
    throw new Error(
      `文本样张自检失败：type=${textParsed.rawType} chapters=${textParsed.chapters
        .map((chapter) => `${chapter.title}:${chapter.text.length}`)
        .join(",")}`
    );
  }
  write(
    "text.umd",
    text,
    `${textParsed.chapters.length} 章，标题「${textParsed.title}」`
  );
};

main();
