export interface Io {
  out: (text: string) => void;
  err: (text: string) => void;
  /** True when both stdin and stdout are terminals, so we can ask questions. */
  interactive: boolean;
  /**
   * A one-line progress update that replaces the previous one; "" clears it.
   * Goes to stderr, and only when stdout is a terminal, so piped output stays clean.
   */
  progress?: (text: string) => void;
}

/**
 * Makes text safe to print in a terminal: removes control characters (ESC and so every ANSI or
 * OSC escape sequence, carriage returns, bells), C1 controls, and the Unicode marks that reorder
 * or hide text (bidirectional overrides and isolates). Line breaks and tabs are kept.
 * Everything the CLI prints goes through this, so text from a repository (commit messages, author
 * emails, folder names) or from a server (titles, labels, names) can't drive the terminal.
 */
export function safeText(text: string): string {
  return text.replace(/[\p{Cc}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu, (c) => (c === "\n" || c === "\t" ? c : ""));
}

export const defaultIo: Io = {
  out: (text) => process.stdout.write(safeText(text) + "\n"),
  err: (text) => process.stderr.write(safeText(text) + "\n"),
  interactive: Boolean(process.stdin.isTTY) && Boolean(process.stdout.isTTY),
  progress: (text) => {
    if (process.stdout.isTTY) process.stderr.write(`\r\x1b[K${safeText(text)}`);
  },
};
