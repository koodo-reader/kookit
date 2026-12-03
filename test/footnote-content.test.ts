import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// getFootnoteContent 的纯文本分支会把脚注文本收集到 content。这里做源码级
// 回归检查：书里的文本可能包含已经解码的 &lt;img onerror=...&gt;，必须在
// 惰性文档里解析，不能写回 main document 元素的 innerHTML。
const source = readFileSync(
  new URL("../src/renders/GeneralRender.ts", import.meta.url),
  "utf8"
);
const start = source.indexOf("async getFootnoteContent");
const end = source.indexOf("handleBatchTransResult", start);
const footnoteContent = source.slice(start, end);

test("脚注纯文本回退在惰性文档中解析", () => {
  assert.ok(start >= 0 && end > start, "getFootnoteContent not found");
  assert.match(
    footnoteContent,
    /new DOMParser\(\)\.parseFromString\(\s*content\s*,\s*"text\/html"\s*\)/
  );
  assert.doesNotMatch(footnoteContent, /node\.innerHTML\s*=\s*content/);
});
