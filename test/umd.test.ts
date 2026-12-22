import test from "node:test";
import assert from "node:assert/strict";
import { deflateSync } from "node:zlib";
import { parseUmd, readImageSize, UMD_MAGIC } from "../src/libs/umd/parser.ts";
import { buildTextChapterHtml, makeUmdBook } from "../src/libs/umd/book.ts";

const word = (value: number): Uint8Array => {
  const output = new Uint8Array(4);
  new DataView(output.buffer).setUint32(0, value >>> 0, true);
  return output;
};

const utf16 = (text: string): Uint8Array => {
  const output = new Uint8Array(text.length * 2);
  const view = new DataView(output.buffer);
  for (let index = 0; index < text.length; index++) {
    view.setUint16(index * 2, text.charCodeAt(index), true);
  }
  return output;
};

const concat = (...parts: Uint8Array[]): Uint8Array => {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const output = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    output.set(part, offset);
    offset += part.length;
  }
  return output;
};

// 功能块：'#' | u16 类型 | u8 标志 | u8 块总长 | 载荷
const func = (type: number, payload: Uint8Array, flag = 0): Uint8Array =>
  concat(
    new Uint8Array([
      0x23,
      type & 0xff,
      (type >> 8) & 0xff,
      flag,
      payload.length + 5,
    ]),
    payload
  );

// 数据块：'$' | u32 id | u32 块总长（含 9 字节头）| 载荷
const data = (id: number, payload: Uint8Array): Uint8Array =>
  concat(new Uint8Array([0x24]), word(id), word(payload.length + 9), payload);

const titleTable = (titles: string[]): Uint8Array =>
  concat(
    ...titles.map((title) => {
      const bytes = utf16(title);
      return concat(new Uint8Array([bytes.length]), bytes);
    })
  );

const offsetTable = (offsets: number[]): Uint8Array =>
  concat(...offsets.map((offset) => word(offset)));

const magic = word(UMD_MAGIC);

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);
const PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00,
]);
// 完整的 1x1 PNG，便于校验图片头尺寸解析
const FULL_PNG = new Uint8Array(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a3ioAAAAASUVORK5CYII=",
    "base64"
  )
);

const SAMPLE_TEXT =
  "第一章 起源\n第一章正文\n第二章 发展\n第二章正文";
const SECOND_CHAPTER_BYTE_OFFSET =
  SAMPLE_TEXT.indexOf("第二章 发展") * 2;

interface TextFixtureOptions {
  text?: string;
  title?: string;
  author?: string;
  chapterTitles?: string[];
  chapterOffsets?: number[];
  chunkBytes?: number;
  reversedIndex?: boolean;
  declaredLength?: number;
  type?: number;
  cover?: Uint8Array;
  skipContentIndex?: boolean;
  corruptChunk?: boolean;
  extraTail?: Uint8Array;
}

const buildTextFixture = (options: TextFixtureOptions = {}): Uint8Array => {
  const text = options.text ?? SAMPLE_TEXT;
  const chapterTitles = options.chapterTitles ?? ["第一章 起源", "第二章 发展"];
  const chapterOffsets = options.chapterOffsets ?? [
    0,
    SECOND_CHAPTER_BYTE_OFFSET,
  ];
  const textBytes = utf16(text);
  const declaredLength = options.declaredLength ?? textBytes.length;
  const chunkBytes = options.chunkBytes ?? 32768;
  const cover = options.cover;

  const chunks: { id: number; bytes: Uint8Array }[] = [];
  for (
    let offset = 0, index = 0;
    offset < textBytes.length;
    offset += chunkBytes, index++
  ) {
    const slice = textBytes.subarray(offset, offset + chunkBytes);
    const compressed = options.corruptChunk
      ? new Uint8Array([0x00, 0x01, 0x02])
      : new Uint8Array(deflateSync(Buffer.from(slice)));
    chunks.push({ id: 201 + index, bytes: compressed });
  }
  const indexIds = chunks.map((chunk) => chunk.id);
  if (options.reversedIndex) indexIds.reverse();

  const parts: Uint8Array[] = [
    magic,
    func(0x01, new Uint8Array([options.type ?? 1, 0, 0])),
    func(0x02, utf16(options.title ?? "测试 UMD")),
    func(0x03, utf16(options.author ?? "测试作者")),
    func(0x04, utf16("2009")),
    func(0x05, utf16("05")),
    func(0x06, utf16("22")),
    func(0x0b, word(declaredLength)),
    func(0x83, word(100)),
    func(0x84, word(101)),
  ];
  if (!options.skipContentIndex) parts.push(func(0x81, word(102)));
  if (cover) parts.push(func(0x82, concat(new Uint8Array([1]), word(103))));

  parts.push(data(100, offsetTable(chapterOffsets)));
  parts.push(data(101, titleTable(chapterTitles)));
  if (!options.skipContentIndex) parts.push(data(102, offsetTable(indexIds)));
  for (const chunk of chunks) parts.push(data(chunk.id, chunk.bytes));
  if (cover) parts.push(data(103, cover));
  if (options.extraTail) parts.push(options.extraTail);
  parts.push(func(0x0c, word(0)));
  return concat(...parts);
};

const END_RECORD = func(0x0c, word(0));

const buildComicFixture = (
  images: Uint8Array[],
  options: { type?: number; titles?: string[] } = {}
): Uint8Array => {
  const parts: Uint8Array[] = [
    magic,
    func(0x01, new Uint8Array([options.type ?? 2, 0, 0])),
    func(0x02, utf16("漫画 UMD")),
  ];
  if (options.titles) {
    parts.push(func(0x84, word(101)), data(101, titleTable(options.titles)));
  }
  parts.push(func(0x0e, new Uint8Array([1])));
  images.forEach((image, index) => parts.push(data(300 + index, image)));
  parts.push(END_RECORD);
  return concat(...parts);
};

const insertBeforeEnd = (bytes: Uint8Array, ...inserts: Uint8Array[]) =>
  concat(bytes.subarray(0, bytes.length - END_RECORD.length), ...inserts, END_RECORD);

test("解析文字 UMD：元数据、章节、封面", () => {
  const parsed = parseUmd(buildTextFixture({ cover: JPEG }));
  assert.equal(parsed.title, "测试 UMD");
  assert.equal(parsed.author, "测试作者");
  assert.equal(parsed.published, "2009-05-22");
  assert.equal(parsed.rawType, 1);
  assert.equal(parsed.chapters.length, 2);
  assert.equal(parsed.chapters[0].title, "第一章 起源");
  assert.equal(parsed.chapters[0].text, "第一章 起源\n第一章正文\n");
  assert.equal(parsed.chapters[1].text, "第二章 发展\n第二章正文");
  assert.equal(parsed.cover?.mime, "image/jpeg");
  assert.deepEqual(Array.from(parsed.cover!.bytes), Array.from(JPEG));
});

test("段落分隔符 U+2029、CRLF 与尾部补零归一", () => {
  const raw = "第一段\u2029第二段\r\n第三段\u2029\u2029";
  const parsed = parseUmd(
    buildTextFixture({
      text: raw + "\u0000".repeat(32),
      chapterTitles: ["第一段"],
      chapterOffsets: [0],
      declaredLength: utf16(raw).length,
    })
  );
  assert.equal(parsed.chapters.length, 1);
  assert.equal(parsed.chapters[0].text, "第一段\n第二段\n第三段\n\n");
});

test("CRLF 正文按原始字节偏移切章后再归一化", () => {
  const text = "第一章 起源\r\n第一章正文\r\n第二章 发展\r\n第二章正文";
  const parsed = parseUmd(
    buildTextFixture({
      text,
      chapterTitles: ["第一章 起源", "第二章 发展"],
      chapterOffsets: [0, text.indexOf("第二章 发展") * 2],
    })
  );
  assert.equal(parsed.chapters.length, 2);
  assert.equal(parsed.chapters[0].text, "第一章 起源\n第一章正文\n");
  assert.equal(parsed.chapters[1].text, "第二章 发展\n第二章正文");
});

test("段首私用区缩进（U+E5E5）还原为全角空格", () => {
  const raw = "\uE5E5\uE5E5第一段\n\uE5E5\uE5E5第二段";
  const parsed = parseUmd(
    buildTextFixture({
      text: raw,
      chapterTitles: ["第一段"],
      chapterOffsets: [0],
    })
  );
  assert.equal(parsed.chapters[0].text, "\u3000\u3000第一段\n\u3000\u3000第二段");
});

test("正文中间的私用区字符不当作缩进", () => {
  // 同一码位仅在段首出现一次、正文中间也出现一次：占比不足，整体保持原样
  const raw = "\uE5E5第一段\n正文里的私用符号\uE5E5";
  const parsed = parseUmd(
    buildTextFixture({
      text: raw,
      chapterTitles: ["第一段"],
      chapterOffsets: [0],
    })
  );
  assert.equal(parsed.chapters[0].text, raw);
});

test("正文索引顺序反了也按文件物理顺序拼接", () => {
  const parsed = parseUmd(buildTextFixture({ reversedIndex: true }));
  assert.equal(parsed.chapters[0].text, "第一章 起源\n第一章正文\n");
  assert.equal(parsed.chapters[1].text, "第二章 发展\n第二章正文");
});

test("奇数偏移被修正、非单调偏移被夹回", () => {
  const parsed = parseUmd(
    buildTextFixture({
      chapterTitles: ["第一章 起源", "第二章 发展"],
      chapterOffsets: [0, SECOND_CHAPTER_BYTE_OFFSET + 1, 8],
    })
  );
  assert.equal(parsed.chapters.length, 3);
  assert.ok(parsed.warnings.some((item) => item.includes("对齐")));
  // 奇数偏移被向下对齐到同一字符边界；第三个偏移被夹回第二个起点，得到空章
  assert.equal(parsed.chapters[1].text, "");
  assert.equal(parsed.chapters[2].text, "第二章 发展\n第二章正文");
});

test("缺少正文索引时按文件顺序回退", () => {
  const parsed = parseUmd(buildTextFixture({ skipContentIndex: true }));
  assert.equal(parsed.chapters[0].text, "第一章 起源\n第一章正文\n");
  assert.equal(parsed.chapters[1].text, "第二章 发展\n第二章正文");
  assert.ok(parsed.warnings.some((item) => item.includes("回退解析")));
});

test("回退解析时跳过无法解压的数据块", () => {
  const parsed = parseUmd(
    buildTextFixture({ skipContentIndex: true, corruptChunk: true })
  );
  assert.ok(parsed.warnings.some((item) => item.includes("跳过无法解压")));
});

test("图片型 UMD：按图片数据块建页", () => {
  const parsed = parseUmd(buildComicFixture([JPEG, PNG, JPEG]));
  assert.equal(parsed.rawType, 2);
  assert.equal(parsed.images.length, 3);
  assert.deepEqual(
    parsed.images.map((image) => image.mime),
    ["image/jpeg", "image/png", "image/jpeg"]
  );
  assert.equal(parsed.chapters.length, 0);
});

test("混排型 UMD：同时得到正文与图片", () => {
  const withImages = insertBeforeEnd(
    buildTextFixture({ type: 3 }),
    func(0x0e, new Uint8Array([1])),
    data(400, JPEG)
  );
  const parsed = parseUmd(withImages);
  assert.equal(parsed.rawType, 3);
  assert.equal(parsed.chapters.length, 2);
  assert.equal(parsed.images.length, 1);
  assert.equal(parsed.images[0].mime, "image/jpeg");
});

test("没有正文也没有图片时报 UMD_NO_CHAPTERS", () => {
  const bytes = concat(
    magic,
    func(0x01, new Uint8Array([1, 0, 0])),
    func(0x03, utf16("作者")),
    END_RECORD
  );
  assert.throws(
    () => parseUmd(bytes),
    (error: any) => error.code === "UMD_NO_CHAPTERS"
  );
});

test("错误文件给出稳定错误码", () => {
  assert.throws(
    () =>
      parseUmd(
        new Uint8Array([0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07])
      ),
    (error: any) => error.code === "UMD_INVALID_FILE"
  );
  assert.throws(
    () => parseUmd(new Uint8Array([0x89, 0x9b])),
    (error: any) => error.code === "UMD_INVALID_FILE"
  );
  assert.throws(
    () => parseUmd(buildTextFixture({ corruptChunk: true })),
    (error: any) => error.code === "UMD_INFLATE_FAILED"
  );
});

test("正文按声明长度截断，忽略尾部补零", () => {
  const text = "正文内容。";
  const parsed = parseUmd(
    buildTextFixture({
      text: text + "\u0000".repeat(16),
      chapterTitles: ["正文"],
      chapterOffsets: [0],
      declaredLength: utf16(text).length,
    })
  );
  assert.equal(parsed.chapters[0].text, text);
});

test("章节 HTML：标题行去重、空行占位、转义、保留行首空白", () => {
  const html = buildTextChapterHtml(
    "第一章 起源",
    "第一章 起源\n　　正文 <b>不是标签</b> & 符号\n\n结尾"
  );
  assert.equal((html.match(/<h1>/g) || []).length, 1);
  assert.ok(!html.includes("<p>第一章 起源</p>"));
  assert.ok(
    html.includes("<p>　　正文 &lt;b&gt;不是标签&lt;/b&gt; &amp; 符号</p>")
  );
  assert.ok(html.includes('<p class="hide"></p>'));
  assert.ok(html.includes("<p>结尾</p>"));
});

test("章节 HTML：正文首行不是标题时单独补标题", () => {
  const html = buildTextChapterHtml("第一章", "正文只有一行");
  assert.ok(html.startsWith("<h1>第一章</h1>"));
  assert.ok(html.includes("<p>正文只有一行</p>"));
});

test("makeUmdBook：目录、章节、封面 Blob 与 href 解析", async () => {
  const book = await makeUmdBook(buildTextFixture({ cover: JPEG }));
  assert.equal(book.metadata.title, "测试 UMD");
  assert.equal(book.metadata.author, "测试作者");
  assert.equal(book.metadata.published, "2009-05-22");
  assert.equal(book.metadata.layout, "");
  assert.equal(book.rendition.layout, "reflowable");
  assert.equal(book.rendition.viewport, undefined);
  assert.equal(book.sections.length, 2);
  assert.deepEqual(
    book.toc.map((item: any) => item.label),
    ["第一章 起源", "第二章 发展"]
  );
  assert.deepEqual(
    book.toc.map((item: any) => item.href),
    ["0", "1"]
  );
  assert.deepEqual(book.resolveHrefIndex("1"), { index: 1 });
  assert.deepEqual(book.resolveHrefIndex("99"), { index: 0 });
  const url = await book.sections[0].load();
  assert.ok(url.startsWith("blob:"));
  const cover = book.getCover();
  assert.ok(cover instanceof Blob);
  assert.equal(cover.type, "image/jpeg");
});

test("makeUmdBook：图片 UMD 逐图成节，有标题用标题", async () => {
  const book = await makeUmdBook(
    buildComicFixture([JPEG, FULL_PNG], { titles: ["封面页", "正文页"] })
  );
  assert.equal(book.metadata.layout, "pre-paginated");
  assert.equal(book.rendition.layout, "pre-paginated");
  assert.deepEqual(book.rendition.viewport, { width: 1000, height: 1000 });
  assert.equal(book.sections.length, 2);
  assert.deepEqual(
    book.toc.map((item: any) => item.label),
    ["封面页", "正文页"]
  );
});

test("makeUmdBook：图片 UMD 无标题时用页码", async () => {
  const book = await makeUmdBook(buildComicFixture([JPEG, PNG]));
  assert.deepEqual(
    book.toc.map((item: any) => item.label),
    ["第1页", "第2页"]
  );
});

test("makeUmdBook：标题数与图片数不一致时回落页码", async () => {
  const book = await makeUmdBook(
    buildComicFixture([JPEG, PNG], { titles: ["第1话"] })
  );
  assert.deepEqual(
    book.toc.map((item: any) => item.label),
    ["第1页", "第2页"]
  );
});

test("makeUmdBook：混排 UMD 在正文后追加插图章节", async () => {
  const withImages = insertBeforeEnd(
    buildTextFixture({ type: 3 }),
    func(0x0e, new Uint8Array([1])),
    data(400, JPEG)
  );
  const book = await makeUmdBook(withImages);
  assert.equal(book.metadata.layout, "");
  assert.equal(book.rendition.layout, "reflowable");
  assert.equal(book.sections.length, 3);
  assert.deepEqual(
    book.toc.map((item: any) => item.label),
    ["第一章 起源", "第二章 发展", "插图"]
  );
});

test("makeUmdBook：插图过多时按 20 张分段", async () => {
  const images = Array.from({ length: 21 }, (_, index) => data(500 + index, JPEG));
  const withImages = insertBeforeEnd(
    buildTextFixture({ type: 3 }),
    func(0x0e, new Uint8Array([1])),
    ...images
  );
  const book = await makeUmdBook(withImages);
  assert.equal(book.sections.length, 4);
  assert.deepEqual(
    book.toc.map((item: any) => item.label),
    ["第一章 起源", "第二章 发展", "插图 1", "插图 2"]
  );
});

test("图片型 UMD 未写图片功能块时按文件头回退识别", () => {
  const bytes = concat(
    magic,
    func(0x01, new Uint8Array([2, 0, 0])),
    func(0x02, utf16("无标记漫画")),
    data(300, JPEG),
    data(301, PNG),
    END_RECORD
  );
  const parsed = parseUmd(bytes);
  assert.equal(parsed.images.length, 2);
  assert.deepEqual(
    parsed.images.map((image) => image.mime),
    ["image/jpeg", "image/png"]
  );
  assert.ok(parsed.warnings.some((item) => item.includes("回退识别")));
});

test("封面类型标记为 2 时按 png 识别", () => {
  const withCover = insertBeforeEnd(
    buildTextFixture(),
    func(0x82, concat(new Uint8Array([2]), word(103))),
    data(103, PNG)
  );
  const parsed = parseUmd(withCover);
  assert.equal(parsed.cover?.mime, "image/png");
});

test("type 2 夹带文字时仍按固定版式图片渲染", async () => {
  const withText = insertBeforeEnd(
    buildTextFixture({ type: 2, cover: undefined }),
    func(0x0e, new Uint8Array([1])),
    data(400, JPEG),
    data(401, PNG)
  );
  const book = await makeUmdBook(withText);
  assert.equal(book.metadata.layout, "pre-paginated");
  // 文字章节被忽略，只剩两页图片（若走可重排会是 2 章正文 + 1 个插图章节）
  assert.equal(book.sections.length, 2);
});

test("type 3 只有图片时按固定版式渲染", async () => {
  const bytes = concat(
    magic,
    func(0x01, new Uint8Array([3, 0, 0])),
    func(0x02, utf16("纯图集")),
    func(0x0e, new Uint8Array([1])),
    data(300, PNG),
    END_RECORD
  );
  const book = await makeUmdBook(bytes);
  assert.equal(book.metadata.layout, "pre-paginated");
  assert.equal(book.sections.length, 1);
});

test("从图片文件头读取尺寸（PNG / JPEG / GIF / BMP）", () => {
  assert.deepEqual(readImageSize(FULL_PNG), { width: 1, height: 1 });

  const jpeg = new Uint8Array([
    0xff, 0xd8, // SOI
    0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, // APP0（无尺寸）
    0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x02, 0x00, 0x03, 0x03,
    0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01,
  ]);
  assert.deepEqual(readImageSize(jpeg), { width: 3, height: 2 });

  const gif = new Uint8Array([
    0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x40, 0x01, 0xf0, 0x00,
  ]);
  assert.deepEqual(readImageSize(gif), { width: 320, height: 240 });

  const bmp = new Uint8Array(30);
  bmp[0] = 0x42;
  bmp[1] = 0x4d;
  bmp[18] = 0x10;
  bmp[19] = 0x00;
  bmp[22] = 0x20;
  bmp[23] = 0x00;
  assert.deepEqual(readImageSize(bmp), { width: 16, height: 32 });

  assert.equal(readImageSize(JPEG), null);
});

test("视口比例按最常见图片尺寸计算", async () => {
  const wide = new Uint8Array([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
    0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x06, 0x40, 0x00, 0x00, 0x04, 0x38,
  ]);
  const book = await makeUmdBook(buildComicFixture([wide, wide, FULL_PNG]));
  // 1600x1080 出现两次，1x1 出现一次，取 1.481
  assert.ok(book.rendition.viewport);
  assert.ok(
    Math.abs(
      book.rendition.viewport.width / book.rendition.viewport.height - 1.481
    ) < 0.001
  );
});
