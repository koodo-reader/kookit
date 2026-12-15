let keywords = [
  "章",
  "节",
  "回",
  "節",
  "卷",
  "部",
  "輯",
  "辑",
  "話",
  "集",
  "话",
  "篇",
  " ",
  "　",
];
let containChars = [];
// let containChars = ["[", "。", "；", ";"];
let startWithChars = [
  "CHAPTER",
  "Chapter",
  "EPISODE",
  "Episode",
  "序章",
  "前言",
  "声明",
  "写在前面的话",
  "后记",
  "楔子",
  "后序",
  "章节目录",
  "尾声",
  "聲明",
  "引子",
  "序言",
  "题记",
  "开篇",
  "开篇词",
  "卷首",
  "卷首语",
  "引言",
  "导言",
  "入话",
  "作者的话",
  "写在前面",
  "重要声明",
  "免责声明",
  "版权声明",
  "致读者",
  "特别说明",
  "终章",
  "大结局",
  "完结感言",
  "完结篇",
  "写在后面的话",
  "作者有话说",
  "感言",
  "番外",
  "番外篇",
  "外传",
  "特别篇",
  "特别篇目",
  "附录",
  "小剧场",
  "彩蛋",
  "寫在前面的話",
  "後記",
  "後序",
  "章節目錄",
  "尾聲",
  "題記",
  "開篇",
  "開篇詞",
  "卷首語",
  "導言",
  "入話",
  "作者的話",
  "寫在前面",
  "重要聲明",
  "免責聲明",
  "版權聲明",
  "致讀者",
  "特別說明",
  "終章",
  "大結局",
  "完結感言",
  "完結篇",
  "寫在後面的話",
  "作者有話說",
  "外傳",
  "特別篇",
  "特別篇目",
  "附錄",
  "小劇場",
];
let startWithNumAndChars = [" ", "　", "、", "·", ".", "：", ":"];
export const findLastIndex = (arr: any[], callback: (item: any) => boolean) => {
  for (let i = arr.length - 1; i >= 0; i--) {
    if (callback(arr[i])) {
      return i;
    }
  }
  return -1;
};
export const txtToHtml = (
  text: string,
  parserRegex: string,
  bookLocation?: any
) => {
  let lines = text.split("\n");
  if (lines.length === 1) {
    lines = text.split("\r");
  }

  const htmlParts: string[] = []; // Use an array to store HTML parts
  let isRefresh = false;
  let noTitle = false;
  if (bookLocation && bookLocation.refresh) {
    isRefresh = true;
  }
  if (bookLocation && bookLocation.noTitle) {
    noTitle = true;
  }
  if (noTitle) {
    //分章方式改成每500行分一章，且不进行标题识别
    let chapterIndex = 0;
    for (let i = 0; i < lines.length; i += 500) {
      const chapterLines = lines.slice(i, i + 500);
      htmlParts.push(`<h1 class="hide">Chapter ${chapterIndex}</h1>`); // Push chapter title to array
      chapterLines.forEach((line) => {
        if (line.trim() === "") {
          htmlParts.push(`<p class="hide">${line}</p>`); // Push line break for empty lines
        } else {
          htmlParts.push(`<p>${line}</p>`); // Push line content to array
        }
      });
      chapterIndex++;
    }
  } else if (lines.length > 10000 && !isRefresh) {
    if (!bookLocation || !bookLocation.chapterTitle) {
      bookLocation = {
        text: lines[0],
        chapterTitle: "",
        chapterDocIndex: 0,
      };
    }
    if (!bookLocation.text) {
      bookLocation.text = bookLocation.chapterTitle || "";
    }
    // --- Slicing and Title Identification Logic ---
    // 阅读行可能并非全文唯一（如每章前重复的页眉/水印），取第一处匹配会把
    // 切片带回书首。先定位保存章节的标题行：页眉在标题前几行，正文在标题
    // 之后，都没匹配到时退回第一处匹配
    const cleanedLocationText = cleanText(bookLocation.text);
    const cleanedChapterTitle = cleanText(bookLocation.chapterTitle || "");
    let titleLineIndex = -1;
    if (cleanedChapterTitle) {
      titleLineIndex = findLastIndex(lines, (item) => {
        return item && cleanText(item) === cleanedChapterTitle;
      });
    }
    let targetLineIndex = -1;
    if (titleLineIndex > -1) {
      for (let i = titleLineIndex; i >= Math.max(titleLineIndex - 4, 0); i--) {
        if (cleanText(lines[i]) === cleanedLocationText) {
          targetLineIndex = i;
          break;
        }
      }
      if (targetLineIndex === -1) {
        for (let i = titleLineIndex + 1; i < lines.length; i++) {
          if (cleanText(lines[i]) === cleanedLocationText) {
            targetLineIndex = i;
            break;
          }
        }
      }
    }
    if (targetLineIndex === -1) {
      targetLineIndex = lines.findIndex((item) => {
        // Optimization: cleanText called only once here if needed often
        return cleanText(item) === cleanedLocationText;
      });
    }
    if (targetLineIndex === -1) {
      // 阅读行已不存在（如文件被编辑过）时，以章节标题为中心切片
      targetLineIndex = titleLineIndex;
    }
    if (targetLineIndex === -1) {
      targetLineIndex = 0;
    }

    // Slice the lines array
    const startIndex = Math.max(targetLineIndex - 3000, 0);
    const endIndex = Math.min(targetLineIndex + 3000, lines.length);
    const relevantLines = lines.slice(startIndex, endIndex); // Process only the relevant slice
    // Identify potential titles within the relevant slice
    const titlesInSlice = relevantLines.filter((item) => {
      return item && isTitle(item, parserRegex);
    });
    if (titlesInSlice.length <= 1) {
      // Fallback to processing the entire file if no titles found in slice
      return txtToHtml(text, parserRegex, { noTitle: true });
    }

    // Create a Set of cleaned titles for fast lookup
    const cleanedTitlesSet = new Set(
      titlesInSlice.map((title) => cleanText(title))
    );

    // 预扫描：按与整篇解析一致的规则算出切片内存活的章节标题
    // （后面没有正文的标题会降级剔除，如书首目录条目），
    // 占位章节数必须按存活标题计算，否则切片与整篇解析的章节序号错位
    const chapterTitleList: string[] = [];
    let hasContent = false;
    for (const item of relevantLines) {
      const cleanedItem = cleanText(item);
      if (cleanedItem && cleanedTitlesSet.has(cleanedItem)) {
        if (chapterTitleList.length > 0 && !hasContent) {
          chapterTitleList.pop(); // 上一个标题只有标题没有正文，降级剔除
        }
        chapterTitleList.push(cleanedItem);
        hasContent = false;
      } else if (item.trim() !== "") {
        hasContent = true;
      }
    }

    let targetTitleIndex = findLastIndex(chapterTitleList, (item) => {
      return item === cleanText(bookLocation.chapterTitle);
    });
    if (targetTitleIndex === -1) {
      targetTitleIndex = 0;
    }

    // --- Prepending Logic (if needed) ---
    // This part seems related to chapter indexing, ensure it uses the correct indices based on the slice
    if (targetTitleIndex < parseInt(bookLocation.chapterDocIndex || "0") - 1) {
      let prependLength =
        parseInt(bookLocation.chapterDocIndex || "0") - targetTitleIndex;
      if (prependLength > 0) {
        for (let i = 0; i < prependLength; i++) {
          // Push to array instead of concatenating
          htmlParts.push(`<h1>Prepend ${i}</h1>`);
          htmlParts.push(`<p>Text ${i}</p>`);
        }
      }
    }

    // --- Main Loop for Relevant Lines ---
    // 降级规则与上面的预扫描一致：被剔除的标题改写为正文段落
    let lastTitleIndex = -1;
    let hasContentSinceTitle = false;
    for (const item of relevantLines) {
      // Iterate over the sliced array
      const cleanedItem = cleanText(item); // Clean once per line
      // Use the Set for O(1) average lookup
      if (cleanedItem && cleanedTitlesSet.has(cleanedItem)) {
        if (lastTitleIndex !== -1 && !hasContentSinceTitle) {
          // 上一个标题只有标题没有正文，降级为正文段落，剔除出目录
          htmlParts[lastTitleIndex] = `<p>${htmlParts[lastTitleIndex].slice(
            4,
            -5
          )}</p>`;
        }
        lastTitleIndex = htmlParts.length;
        htmlParts.push(`<h1>${item}</h1>`); // Push to array
        hasContentSinceTitle = false;
      } else {
        if (item.trim() === "") {
          htmlParts.push(`<p class="hide">${item}</p>`); // Push line break for empty lines
          continue; // Skip further processing for empty lines
        }
        // Avoid cleaning again if not necessary, use original item for content
        htmlParts.push(`<p>${item}</p>`); // Push to array
        hasContentSinceTitle = true;
      }
    }
  } else {
    // --- Loop for Full File (if not large or no bookLocation) ---
    let lastTitleIndex = -1;
    let hasContentSinceTitle = false;
    for (const item of lines) {
      if (item && isTitle(item, parserRegex)) {
        if (lastTitleIndex !== -1 && !hasContentSinceTitle) {
          // 上一个章节只有标题没有正文，降级为正文段落，剔除出目录
          htmlParts[lastTitleIndex] = `<p>${htmlParts[lastTitleIndex].slice(
            4,
            -5
          )}</p>`;
        }
        lastTitleIndex = htmlParts.length;
        htmlParts.push(`<h1>${item}</h1>`); // Push to array
        hasContentSinceTitle = false;
      } else {
        if (item.trim() === "") {
          htmlParts.push(`<p class="hide">${item}</p>`); // Push line break for empty lines
          continue; // Skip further processing for empty lines
        }
        htmlParts.push(`<p>${item}</p>`); // Push to array
        hasContentSinceTitle = true;
      }
    }
    if (lastTitleIndex !== -1 && !hasContentSinceTitle) {
      // 文件末尾最后一个标题只有标题没有正文，降级为正文段落，剔除出目录
      htmlParts[lastTitleIndex] = `<p>${htmlParts[lastTitleIndex].slice(
        4,
        -5
      )}</p>`;
    }
  }

  // Join the array at the end
  const finalHtml = htmlParts.join("");

  if (finalHtml && finalHtml.includes("<h1")) {
    return finalHtml;
  } else {
    return txtToHtml(text, parserRegex, { noTitle: true });
  }
};
export const cleanText = (str) => {
  return str
    .trim()
    .replace(/(\r\n|\n|\r|\t)/gm, "")
    .substring(0, 100)
    .split("")
    .filter(
      (item: string) =>
        item !== "=" && item !== "-" && item !== "_" && item !== "+"
    )
    .join("");
};
export const isTitle = (line: any, parserRegex: string = "") => {
  if (parserRegex) {
    return new RegExp(parserRegex).test(line);
  }
  line = cleanText(line); // Clean once per line
  return (
    line &&
    line.length < 50 &&
    !isContain(line) &&
    (isStartWithChars(line) ||
      (line.startsWith("第") && startWithDI(line)) ||
      (line.startsWith("卷") && startWithJUAN(line)) ||
      (line.indexOf("第") > -1 &&
        line.lastIndexOf("第") < 7 &&
        startWithDI(line.substr(line.indexOf("第")))))
  );
};

const isContain = (line: string) => {
  return containChars.filter((item) => line.indexOf(item) > -1).length > 0;
};
const isStartWithChars = (line: string) => {
  return startWithChars.filter((item) => line.startsWith(item)).length > 0;
};
//过于敏感已弃用
const isStartWithNumAndChars = (line: string) => {
  return (
    startWithNumAndChars.filter(
      (item) =>
        line.indexOf(item) > -1 &&
        (/^[\u4e00\u4e8c\u4e09\u56db\u4e94\u516d\u4e03\u516b\u4e5d\u5341\u767e\u5343\u4e07\u842c\u96f6]+$/.test(
          line.substring(0, line.indexOf(item))
        ) ||
          /^\d+$/.test(line.substring(0, line.indexOf(item))))
    ).length > 0
  );
};
const startWithDI = (line) => {
  let flag = false;
  for (let i = 0; i < keywords.length; i++) {
    if (
      /^[\u96f6\u4e00\u4e8c\u4e09\u56db\u4e94\u516d\u4e03\u516b\u4e5d\u5341\u767e\u5343\u4e07\u4ebf\u5146\u5eff\u5345\u62fe\u4f70\u4edf\u58f9\u8d30\u53c1\u8086\u4f0d\u9646\u67d2\u634c\u7396\u4e24\u842c\u5169]+$/.test(
        line.substring(1, line.indexOf(keywords[i])).trim()
      ) ||
      /^\d+$/.test(line.substring(1, line.indexOf(keywords[i])).trim())
    ) {
      flag = true;
    }
    if (flag) break;
  }
  return flag;
};
const startWithJUAN = (line) => {
  let regExp =
    /^[\u4e00\u4e8c\u4e09\u56db\u4e94\u516d\u4e03\u516b\u4e5d\u5341\u767e\u5343\u4e07\u842c\u96f6]+$/;
  if (
    regExp.test(line.substring(1, line.indexOf(" "))) ||
    /^\d+$/.test(line.substring(1, line.indexOf(" ")))
  )
    return true;
  if (
    regExp.test(line.substring(1, line.indexOf("　"))) ||
    /^\d+$/.test(line.substring(1, line.indexOf("　")))
  )
    return true;
  if (
    regExp.test(line.substring(1, line.indexOf("·"))) ||
    /^\d+$/.test(line.substring(1, line.indexOf("·")))
  )
    return true;
  if (regExp.test(line.substring(1)) || /^\d+$/.test(line.substring(1)))
    return true;
  return false;
};
