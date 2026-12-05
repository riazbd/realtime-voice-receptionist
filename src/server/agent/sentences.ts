const MAX_SEGMENT_CHARS = 170;

const ABBREVIATIONS = new Set([
  "mr",
  "mrs",
  "ms",
  "dr",
  "prof",
  "st",
  "mt",
  "jr",
  "sr",
  "vs",
  "etc",
  "inc",
  "ltd",
  "no",
  "approx",
]);

/**
 * Turns a stream of LLM tokens into speakable sentences.
 *
 * Deliberately conservative: it will wait for the next character when a period
 * might be an abbreviation or a decimal, which is better than sending "Dr." to
 * TTS as its own sentence and making the assistant sound broken.
 */
export class SentenceChunker {
  private buffer = "";

  push(delta: string): string[] {
    if (!delta) return [];
    this.buffer += delta;
    return this.extract(false);
  }

  flush(): string[] {
    return this.extract(true);
  }

  get pending(): string {
    return this.buffer;
  }

  private extract(final: boolean): string[] {
    const text = this.buffer;
    const out: string[] = [];
    let start = 0;

    for (let i = 0; i < text.length; i++) {
      const ch = text[i]!;

      if (ch === "\n") {
        if (i > start) out.push(text.slice(start, i));
        start = i + 1;
        continue;
      }

      if (ch !== "." && ch !== "!" && ch !== "?") continue;

      if (ch === ".") {
        if (text[i - 1] === "." || text[i + 1] === ".") continue; // ellipsis
        const prev = text[i - 1] ?? "";
        const next = text[i + 1] ?? "";
        if (/\d/.test(prev) && /\d/.test(next)) continue; // 3.15, $1.50
        if (this.isAbbreviation(text.slice(start, i))) continue;
      }

      let boundary = i + 1;
      while (boundary < text.length && /["'”’)\]]/.test(text[boundary]!)) boundary++;

      if (!final && boundary >= text.length) break; // wait for the next token
      const after = text[boundary];
      // Models sometimes emit sentences with no space after the punctuation
      // ("...reach you?My phone..."). An uppercase/digit start is a new
      // sentence, so the reply cap can still cut the rambling.
      if (after && !/\s/.test(after) && !/[A-Z0-9"'“(]/.test(after)) continue;

      out.push(text.slice(start, boundary));
      start = boundary;
      while (start < text.length && /\s/.test(text[start]!)) start++;
      i = start - 1;
    }

    this.buffer = start > 0 ? text.slice(start) : text;

    if (final) {
      out.push(...splitLong(this.buffer, MAX_SEGMENT_CHARS));
      this.buffer = "";
    } else {
      out.push(...this.drainLong());
    }

    return out.map((sentence) => sentence.trim()).filter(Boolean);
  }

  private drainLong(): string[] {
    const out: string[] = [];
    while (this.buffer.length > MAX_SEGMENT_CHARS) {
      const cut = lastBreak(this.buffer, MAX_SEGMENT_CHARS);
      if (cut <= 20) break;
      out.push(this.buffer.slice(0, cut));
      this.buffer = this.buffer.slice(cut).replace(/^\s+/, "");
    }
    return out;
  }

  private isAbbreviation(preceding: string): boolean {
    const match = preceding.match(/([A-Za-z][A-Za-z.]*)$/);
    if (!match) return false;
    const token = (match[1] ?? "").toLowerCase();
    if (token.length === 1) return true; // initials: "J."
    if (ABBREVIATIONS.has(token)) return true;
    if (/^(?:[a-z]\.)+[a-z]$/.test(token)) return true; // e.g. "p.m", "u.s"
    return false;
  }
}

function splitLong(input: string, max: number): string[] {
  const out: string[] = [];
  let rest = input.trim();
  while (rest.length > max) {
    const cut = lastBreak(rest, max);
    if (cut <= 20) break;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut).trim();
  }
  if (rest) out.push(rest);
  return out;
}

function lastBreak(text: string, max: number): number {
  for (let i = Math.min(max, text.length - 1); i > max * 0.4; i--) {
    if (/\s/.test(text[i]!)) return i;
  }
  return -1;
}

/** Below this length a sentence is cheap to synthesize whole. */
const CLAUSE_SPLIT_MIN_CHARS = 60;
/** Never produce a fragment shorter than this; tiny fragments sound choppy. */
const MIN_CLAUSE_CHARS = 20;

/**
 * Split one long sentence into clauses for TTS only ("...on Friday; which time
 * works for you?"). Time to first audio grows with the length of the first
 * chunk, so a long sentence starts playing sooner as two shorter ones. The
 * reply budget still counts whole sentences; this runs after it.
 */
export function splitClauses(sentence: string): string[] {
  const text = sentence.trim();
  if (text.length < CLAUSE_SPLIT_MIN_CHARS) return text ? [text] : [];
  const parts = text.split(/(?<=;)\s+|(?<=\S—)\s*/).filter(Boolean);
  const out: string[] = [];
  for (const part of parts) {
    const last = out[out.length - 1];
    if (last !== undefined && (last.length < MIN_CLAUSE_CHARS || part.length < MIN_CLAUSE_CHARS)) {
      out[out.length - 1] = `${last} ${part}`;
    } else {
      out.push(part);
    }
  }
  return out;
}

/** Sentences of a complete text (canned lines, fallbacks), clause-split for TTS. */
export function speechSegments(text: string): string[] {
  const chunker = new SentenceChunker();
  return [...chunker.push(text), ...chunker.flush()].flatMap(splitClauses);
}
