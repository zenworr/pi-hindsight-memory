// Pi joins stdin, all @files and the first prompt without separators. Text
// files have a newline after the opening tag; images have only optional hints.
// The CLI always resolves the path, including when importing Windows sessions.
const FILE_START = /<file name="(?:\/|[A-Za-z]:[\\/]|\\\\)[^\n]*?">(?=\n|<\/file>|\[Image[: ])/;
const SKILL_START = /^<skill name="[^"\n]+" location="[^\n]+">\nReferences are relative to [^\n]+\.\n\n/;

function quoted(prefix: string): boolean {
  const line = prefix.slice(prefix.lastIndexOf("\n") + 1);
  if (/^\s*>/.test(line)) return true;
  let fence: string | undefined;
  for (const match of prefix.matchAll(/^ {0,3}(`{3,}|~{3,})[^\n]*/gm)) {
    if (!fence) fence = match[1];
    else if (match[1]!.startsWith(fence) && match[0].trim() === match[1]) fence = undefined;
  }
  return fence !== undefined;
}

// Pi doesn't escape delimiters in payloads. Use the last framed close so a
// literal closing tag in a file/skill can't expose the remainder of its body.
function afterLast(text: string, pattern: RegExp): number {
  let after = -1;
  for (const end of text.matchAll(pattern)) after = end.index + end[0].length;
  return after;
}

export function piUserText(input: string): string {
  if (!input.includes('<file name="') && !input.startsWith('<skill name="')) return input;
  let text = input.replaceAll("\r\n", "\n");
  if (SKILL_START.test(text)) {
    const after = afterLast(text, /\n<\/skill>(?=\n\n|$)/g);
    if (after >= 0) text = text.slice(after);
  }
  const start = FILE_START.exec(text);
  if (!start) return text;
  const before = text.slice(0, start.index);
  if (before && quoted(before)) return text;
  const after = afterLast(text, /(?:\n|">|\])<\/file>(?=\n|$)/g);
  if (after < start.index + start[0].length) return text;
  return before + text.slice(after);
}
