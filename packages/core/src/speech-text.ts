const speakLimit = 1200;
const continuation = "【后面还有，用户想听再细说】";

export function verbatimText(text: string): string {
  let hadUrl = false;
  const spoken = text
    .replace(/^\s*(?:```|~~~).*$/gm, "")
    .replace(/^\s*#{1,6}\s+|^[ \t]*(?:[-+*]|\d+[.)])\s+|^[ \t]*>\s*/gm, "")
    .replace(/!?\[([^\]\n]+)\]\((?:[^()\n]|\([^()\n]*\))*\)/g, "$1")
    .replace(/(?:https?:\/\/|www\.)[^\s<>"'，。！？；：、）】]+/giu, () => {
      hadUrl = true;
      return "";
    })
    .replace(/^[| \t:-]*\|[| \t:-]*$/gm, "")
    .replace(/^[ \t]*\||\|[ \t]*$/gm, "")
    .replace(/[ \t]*\|[ \t]*/g, "，")
    .replace(/(\*\*|__|~~|\*|_|\x60)([^\n]+?)\1/g, "$2")
    .replace(/[#*0-9]\uFE0F?\u20E3|[\p{Extended_Pictographic}\p{Regional_Indicator}\p{Emoji_Modifier}\u200D]|\uFE0F/gu, "")
    .replace(/【([^】]*)】/g, "（$1）")
    .replace(/^[ \t]+|[ \t]+$/gm, "")
    .replace(/\n{2,}/g, "\n")
    .trim();
  return [spoken, hadUrl && "链接我放在文字里了。"].filter(Boolean).join("\n") || "内容我放在文字里了。";
}

function splitAt(text: string, limit: number): number {
  let head = text.slice(0, limit);
  if (/[\uD800-\uDBFF]$/.test(head)) head = head.slice(0, -1);
  const boundary = head.match(/.*[。！？.!?；;\n]/s)?.[0].length;
  return boundary || head.length;
}

export function shortenSpeech(prefix: string, result: string): { text: string; rest: string[] } {
  if (prefix.length + result.length <= speakLimit) return { text: prefix + result, rest: [] };
  const safePrefix = prefix.length <= 400 ? prefix : "【自然接回刚才的话题。】";
  const first = splitAt(result, speakLimit - safePrefix.length - continuation.length);
  const rest = [];
  for (let offset = first; offset < result.length;) {
    const remaining = result.slice(offset);
    const length = remaining.length > speakLimit ? splitAt(remaining, speakLimit) : remaining.length;
    rest.push(remaining.slice(0, length));
    offset += length;
  }
  return { text: safePrefix + result.slice(0, first) + continuation, rest };
}
