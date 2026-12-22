import { createIframe, handleLayout } from "../utils/layoutUtil";
import GeneralRender from "./GeneralRender";
import { makeHtmlBook } from "../libs/html";
import GeneralParser from "../utils/generalParser";
import { marked } from "marked";
import { getCache } from "../libs/cache.js";
import { readBlobAsText } from "../utils/common";
class MdRender extends GeneralRender {
  mdBuffer: ArrayBuffer;
  constructor(mdBuffer: ArrayBuffer, config: any) {
    super({ ...config, format: "MD" });
    this.mdBuffer = mdBuffer;
  }
  async renderTo(element: HTMLElement) {
    this.element = element;
    if (!this.book) {
      await this.parse();
    }
    let parser = new GeneralParser(this.book);
    this.chapterList = await parser.getChapter(this.book.toc);
    this.chapterDocList = await parser.getChapterDoc();
    createIframe(element, this.isAllowScript);
    let doc = this.getDocument();
    if (!doc) {
      throw new Error("Document unavailable");
    }
    handleLayout(element, this.readerMode, doc);
  }
  async parse() {
    try {
      const blob = new Blob([this.mdBuffer], { type: "text/plain" });
      const text = await readBlobAsText(blob);
      const docStr = await marked(text);
      this.book = makeHtmlBook(docStr, false);
    } catch (error) {
      console.error(error);
      throw error;
    }
  }
  async preCache() {
    if (!this.book) {
      await this.parse();
    }
    return await getCache(this.book);
  }
}
export default MdRender;
