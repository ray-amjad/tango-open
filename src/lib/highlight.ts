const KANA_TAIL = /[ぁ-ゟ]$/;
const escapeHtml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** Wraps the first occurrence of the target word in the sentence's text (never inside a tag) in
 *  `<span class="highlight">`, like the Anki card did. Inflected forms match on the stem
 *  (寄りかかる → 寄りかか in 寄りかかって). Sentences that already mark the word with <b> are left alone. */
export function highlightWord(sentenceHtml: string, wordForm: string): string {
  const word = wordForm.replace(/<[^>]*>/g, "").trim();
  if (!word || /<(b|strong)\b/i.test(sentenceHtml)) return sentenceHtml;
  const candidates = [word];
  const stem = word.slice(0, -1);
  if (KANA_TAIL.test(word) && (stem.length >= 2 || /[\u4e00-\u9fff]/.test(stem))) candidates.push(stem);
  const parts = sentenceHtml.split(/(<[^>]*>)/);
  for (const c of candidates.map(escapeHtml)) {
    for (let i = 0; i < parts.length; i += 2) {
      const at = parts[i].indexOf(c);
      if (at < 0) continue;
      parts[i] = `${parts[i].slice(0, at)}<span class="highlight">${c}</span>${parts[i].slice(at + c.length)}`;
      return parts.join("");
    }
  }
  return sentenceHtml;
}
