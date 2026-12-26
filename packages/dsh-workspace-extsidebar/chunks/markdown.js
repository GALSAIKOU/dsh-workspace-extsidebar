/* Lazy chunk: the workspace sidebar's self-drawn markdown renderer.
 * Registered on the plugin-owned global registry (NOT window.__ModuleLoader__):
 *   window.__wsrChunks__.markdown = { renderMarkdown, markdownToc }
 * Served by the plugin host half at /workspace-region/bundle/markdown.js and
 * injected on first markdown open (see client.js loadMarkdownRenderer). */
(function () {
  var registry = (typeof window !== "undefined" && window.__wsrChunks__) || {};
  if (typeof window !== "undefined") window.__wsrChunks__ = registry;

  function escapeHtml(value) {
    return String(value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function escapeAttr(value) {
    return escapeHtml(value).replace(/'/g, "&#39;");
  }

  function splitRow(line) {
    return line
      .trim()
      .replace(/^\|/, "")
      .replace(/\|$/, "")
      .split("|")
      .map(function (cell) { return cell.trim(); });
  }

  // Source lines with the front-matter prefix skipped. `start` is the 0-based
  // physical line index where content begins, so every emitted block keeps its
  // real 1-based physical line (`data-src-line`) for Ctrl+G line jumps.
  function sourceLinesOf(text) {
    var normalized = String(text || "").replace(/\r\n/g, "\n");
    var lines = normalized.split("\n");
    var start = 0;
    var front = /^\uFEFF?---\n[\s\S]*?\n---\n/.exec(normalized);
    if (front !== null) start = front[0].split("\n").length - 1;
    return { lines: lines, start: start };
  }

  function markdownInline(source) {
    return escapeHtml(source)
      .replace(/`([^`]+)`/g, function (_m, code) { return "<code>" + code + "</code>"; })
      .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
      .replace(/\*([^*]+)\*/g, "<em>$1</em>")
      .replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, '<img alt="$1" src="$2">')
      .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noreferrer">$1</a>');
  }

  // GitHub-style heading slug for in-document / cross-document anchors. The
  // renderer keeps the stable `md-N` ids for the outline and adds this slug on
  // `data-md-slug`; the standalone UI resolves `[x](#heading)` against both.
  function headingPlainText(raw) {
    return String(raw || "")
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
      .replace(/`([^`]*)`/g, "$1")
      .replace(/\*\*([^*]+)\*\*/g, "$1")
      .replace(/\*([^*]+)\*/g, "$1")
      .replace(/<[^>]*>/g, "")
      .trim();
  }

  function slugifyHeading(raw) {
    var text = headingPlainText(raw).toLowerCase();
    try {
      return text.replace(/[^\p{L}\p{N}\s_-]+/gu, "").replace(/\s+/g, "-");
    } catch (_noUnicodeProperty) {
      return text.replace(/[^\w\u00C0-\uFFFF\s-]+/g, "").replace(/\s+/g, "-");
    }
  }

  function uniqueSlug(slug, counts) {
    if (slug === "") return "";
    var count = counts[slug] || 0;
    counts[slug] = count + 1;
    return count === 0 ? slug : slug + "-" + String(count);
  }

  // 列表层级行首解析。约定：前导空白每字符（空格/Tab）算一层，"- " 标记串里
  // 每多写一个 "- " 算一层，封顶 5 层；空格缩出来的层级渲染成空心点
  // （wsr-mdLiHollow），多写 "- " 的层级保持默认实心点，缩进量见 style.css
  // 的 wsr-mdLiD2..D5。有序行与其它标记行维持第一层平铺。
  function parseListItem(raw, srcLine) {
    var cursor = 0;
    var spaceLevels = 0;
    while (cursor < raw.length && (raw.charAt(cursor) === " " || raw.charAt(cursor) === "\t")) {
      spaceLevels += 1;
      cursor += 1;
    }
    var markers = 0;
    for (;;) {
      var ch = raw.charAt(cursor);
      if ((ch === "-" || ch === "*" || ch === "+") && /\s/.test(raw.charAt(cursor + 1))) {
        markers += 1;
        cursor += 1;
        while (cursor < raw.length && (raw.charAt(cursor) === " " || raw.charAt(cursor) === "\t")) cursor += 1;
        continue;
      }
      break;
    }
    if (markers === 0) {
      return { depth: 1, hollow: false, text: raw.replace(/^\s*(?:[-*+]|\d+\.)\s+/, ""), srcLine: srcLine };
    }
    var depth = Math.min(1 + spaceLevels + markers - 1, 5);
    return { depth: depth, hollow: spaceLevels > 0, text: raw.slice(cursor), srcLine: srcLine };
  }

  function renderMarkdown(text) {
    var parsed = sourceLinesOf(text);
    var lines = parsed.lines;
    var out = [];
    var headings = 0;
    var slugCounts = {};
    var index = parsed.start;
    while (index < lines.length) {
      var line = lines[index];
      if (line.trim() === "") { index += 1; continue; }
      var startLine = index + 1;
      var fence = /^```(\w*)\s*$/.exec(line.trim());
      if (fence !== null) {
        var language = (fence[1] || "").toLowerCase();
        var buffer = [];
        index += 1;
        while (index < lines.length && !/^```\s*$/.test(lines[index].trim())) { buffer.push(lines[index]); index += 1; }
        index += 1;
        var source = buffer.join("\n");
        if (language === "mermaid") {
          out.push('<div class="wsr-mermaid" data-src-line="' + startLine + '" data-mermaid="' + escapeAttr(source) + '"><pre class="wsr-mermaidCode">' + escapeHtml(source) + "</pre></div>");
        } else {
          out.push('<pre class="wsr-codeBlock" data-src-line="' + startLine + '"' + (language === "" ? "" : ' data-lang="' + escapeAttr(language) + '"') + "><code>" + escapeHtml(source) + "</code></pre>");
        }
        continue;
      }
      var heading = /^(#{1,6})\s+(.*)$/.exec(line);
      if (heading !== null) {
        var level = heading[1].length;
        var id = "md-" + String(headings);
        headings += 1;
        var slug = uniqueSlug(slugifyHeading(heading[2]), slugCounts);
        var slugAttr = slug === "" ? "" : ' data-md-slug="' + escapeAttr(slug) + '"';
        out.push("<h" + level + ' id="' + id + '"' + slugAttr + ' data-src-line="' + startLine + '">' + markdownInline(heading[2]) + "</h" + level + ">");
        index += 1;
        continue;
      }
      if (/^\s*(?:-{3,}|\*{3,})\s*$/.test(line)) { out.push('<hr data-src-line="' + startLine + '">'); index += 1; continue; }
      if (/^\s*>\s?/.test(line)) {
        var quote = [];
        while (index < lines.length && /^\s*>\s?/.test(lines[index])) { quote.push(lines[index].replace(/^\s*>\s?/, "")); index += 1; }
        out.push('<blockquote data-src-line="' + startLine + '">' + markdownInline(quote.join(" ")) + "</blockquote>");
        continue;
      }
      if (/\|.*\|/.test(line) && index + 1 < lines.length && /^\s*\|?[\s:|-]+\|?\s*$/.test(lines[index + 1])) {
        var header = splitRow(line);
        index += 2;
        var rows = [];
        while (index < lines.length && /\|.*\|/.test(lines[index])) { rows.push(splitRow(lines[index])); index += 1; }
        out.push(
          '<table data-src-line="' + startLine + '"><thead><tr>' +
            header.map(function (cell) { return "<th>" + markdownInline(cell) + "</th>"; }).join("") +
            "</tr></thead><tbody>" +
            rows.map(function (row) { return "<tr>" + row.map(function (cell) { return "<td>" + markdownInline(cell) + "</td>"; }).join("") + "</tr>"; }).join("") +
            "</tbody></table>",
        );
        continue;
      }
      if (/^\s*(?:[-*+]|\d+\.)\s+/.test(line)) {
        var ordered = /^\s*\d+\./.test(line);
        var tag = ordered ? "ol" : "ul";
        var items = [];
        while (index < lines.length && /^\s*(?:[-*+]|\d+\.)\s+/.test(lines[index])) { items.push(parseListItem(lines[index], index + 1)); index += 1; }
        out.push("<" + tag + ' data-src-line="' + startLine + '">' + items.map(function (item) {
          var attrs = ' data-src-line="' + item.srcLine + '"';
          if (item.depth > 1) attrs += ' class="wsr-mdLiD' + item.depth + (item.hollow ? " wsr-mdLiHollow" : "") + '"';
          return "<li" + attrs + ">" + markdownInline(item.text) + "</li>";
        }).join("") + "</" + tag + ">");
        continue;
      }
      var paragraph = [line];
      index += 1;
      while (
        index < lines.length &&
        lines[index].trim() !== "" &&
        !/^(#{1,6})\s/.test(lines[index]) &&
        !/^\s*(?:[-*+]|\d+\.)\s+/.test(lines[index]) &&
        !/^\s*>/.test(lines[index]) &&
        !/^```/.test(lines[index].trim()) &&
        !/\|.*\|/.test(lines[index])
      ) {
        paragraph.push(lines[index]);
        index += 1;
      }
      out.push('<p data-src-line="' + startLine + '">' + markdownInline(paragraph.join(" ")) + "</p>");
    }
    return out.join("\n");
  }

  function markdownToc(text) {
    var out = [];
    var source = sourceLinesOf(text);
    var lines = source.lines;
    for (var i = source.start; i < lines.length; i += 1) {
      var heading = /^(#{1,6})\s+(.*)$/.exec(lines[i]);
      if (heading === null) continue;
      out.push({ id: "md-" + String(out.length), level: heading[1].length, label: heading[2].replace(/[*_`]/g, "").trim() });
    }
    return out;
  }

  registry.markdown = { renderMarkdown: renderMarkdown, markdownToc: markdownToc, slugifyHeading: slugifyHeading };
})();
