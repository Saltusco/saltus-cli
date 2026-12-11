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

export const defaultIo: Io = {
  out: (text) => process.stdout.write(text + "\n"),
  err: (text) => process.stderr.write(text + "\n"),
  interactive: Boolean(process.stdin.isTTY) && Boolean(process.stdout.isTTY),
  progress: (text) => {
    if (process.stdout.isTTY) process.stderr.write(`\r\x1b[K${text}`);
  },
};
