export interface Io {
  out: (text: string) => void;
  err: (text: string) => void;
  /** True when both stdin and stdout are terminals, so we can ask questions. */
  interactive: boolean;
}

export const defaultIo: Io = {
  out: (text) => process.stdout.write(text + "\n"),
  err: (text) => process.stderr.write(text + "\n"),
  interactive: Boolean(process.stdin.isTTY) && Boolean(process.stdout.isTTY),
};
