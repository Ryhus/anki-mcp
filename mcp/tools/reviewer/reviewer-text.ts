import { parseFragment, type DefaultTreeAdapterTypes } from "parse5";

const sourceByteLimit = 256 * 1024;
const textLimit = 4_000;
const omitted = new Set(["script", "style", "template", "noscript", "iframe", "object", "svg"]);
const separators = new Set(["br", "hr", "div", "p", "li", "tr", "td", "th", "section", "h1", "h2", "h3"]);

/** Plain text from just the visible side; never loads media, CSS, or scripts. */
export function extractReviewerText(html: string): { text: string | null; textTruncated: boolean } {
  if (Buffer.byteLength(html, "utf8") > sourceByteLimit) return { text: null, textTruncated: true };
  const parts: string[] = [];
  const pending: Array<DefaultTreeAdapterTypes.ChildNode | null> = parseFragment(html).childNodes.toReversed();
  while (pending.length > 0) {
    const node = pending.pop();
    if (node == null) parts.push(" ");
    else if ("value" in node) parts.push(node.value);
    else if ("tagName" in node && !omitted.has(node.tagName) && !node.attrs.some(({ name }) => name === "hidden")) {
      if (separators.has(node.tagName)) {
        parts.push(" ");
        pending.push(null);
      }
      for (let i = node.childNodes.length - 1; i >= 0; i--) pending.push(node.childNodes[i]!);
    }
  }
  const text = parts.join("").replace(/\s+/gu, " ").trim();
  if (text.length <= textLimit) return { text, textTruncated: false };
  // Avoid splitting a surrogate pair at the output boundary.
  return { text: `${text.slice(0, textLimit - 1).toWellFormed()}…`, textTruncated: true };
}
