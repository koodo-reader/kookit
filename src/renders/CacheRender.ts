import { createIframe, handleLayout } from "../utils/layoutUtil";
import GeneralRender from "./GeneralRender";
import { makeCacheBook } from "../libs/cache";
import GeneralParser from "../utils/generalParser";

class CacheRender extends GeneralRender {
  cacheBuffer: ArrayBuffer;
  constructor(cacheBuffer: ArrayBuffer, config: any) {
    super({ ...config, format: "CACHE" });
    this.cacheBuffer = cacheBuffer;
  }
  async renderTo(element: HTMLElement) {
    this.element = element;
    this.book = await makeCacheBook(this.cacheBuffer);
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
}
export default CacheRender;
