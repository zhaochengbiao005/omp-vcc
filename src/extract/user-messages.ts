import type { NormalizedBlock } from "../types";
import { clip } from "../core/content";
import { SKILL_BLOCK_RE } from "../core/skill-collapse";

const USER_MESSAGE_CHARS = 300;
const USER_MESSAGES_KEPT = 15;

const segmenter = new Intl.Segmenter(undefined, { granularity: "word" });

const wordCount = (text: string): number => {
  let n = 0;
  for (const seg of segmenter.segment(text)) {
    if (/[\p{L}\p{N}]/u.test(seg.segment)) n++;
  }
  return n;
};

const userLine = (text: string): string => {
  const skills: string[] = [];
  const rest = text
    .replace(SKILL_BLOCK_RE, (_, name: string) => {
      skills.push(name);
      return " ";
    })
    .replace(/\s+/g, " ")
    .trim();
  if (rest.startsWith("<") || wordCount(rest) < 2) return "";
  return clip(skills.length > 0 ? `[skill: ${skills.join(", ")}] ${rest}` : rest, USER_MESSAGE_CHARS);
};

export const keepNewestUserMessages = (lines: string[]): string[] => {
  const seq: string[] = [];
  for (const l of lines) {
    const at = seq.indexOf(l);
    if (at >= 0) seq.splice(at, 1);
    seq.push(l);
  }
  return seq.slice(-USER_MESSAGES_KEPT);
};

export const extractUserMessages = (blocks: NormalizedBlock[]): string[] => {
  const lines: string[] = [];
  for (const b of blocks) {
    if (b.kind !== "user" || b.injected) continue;
    const line = userLine(b.text);
    if (line) lines.push(line);
  }
  return lines;
};
