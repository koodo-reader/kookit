import { createIframe, handleLayout } from "../utils/layoutUtil";
import GeneralRender from "./GeneralRender";
import { makeHtmlBook } from "../libs/html";
import GeneralParser from "../utils/generalParser";
import { mimetype } from "../utils/mimetype";
import mhtml2html from "mhtml2html";
import { getCache } from "../libs/cache.js";
import { readBlobAsText } from "../utils/common";
class HtmlRender extends GeneralRender {
  htmlBuffer: ArrayBuffer;
  constructor(htmlBuffer: ArrayBuffer, config: any) {
    super(config);
    this.htmlBuffer = htmlBuffer;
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
      const blob = new Blob([this.htmlBuffer], {
        type: mimetype[this.format.toLocaleLowerCase()],
      });
      let html = await readBlobAsText(blob);
      if (this.format === "MHTML") {
        html =
          mhtml2html.convert(html).window.document.documentElement.innerHTML;
      }
      this.book = makeHtmlBook(html, false);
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
export default HtmlRender;
