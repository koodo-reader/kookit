import { createIframe, handleLayout } from "../utils/layoutUtil";
import GeneralRender from "./GeneralRender";
import { makeHtmlBook } from "../libs/html";
import GeneralParser from "../utils/generalParser";
import mammoth from "mammoth";
import { getCache } from "../libs/cache.js";
class DocxRender extends GeneralRender {
  docxBuffer: ArrayBuffer;
  constructor(docxBuffer: ArrayBuffer, config: any) {
    super({ ...config, format: "DOCX" });
    this.docxBuffer = docxBuffer;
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
      const res: any = await mammoth.convertToHtml({
        arrayBuffer: this.docxBuffer,
      });
      this.book = makeHtmlBook(res.value, false);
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
export default DocxRender;
