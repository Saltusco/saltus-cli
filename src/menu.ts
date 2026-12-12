import { emitKeypressEvents } from "node:readline";
import { createInterface } from "node:readline/promises";
import type { Deps } from "./deps.js";
import type { Io } from "./io.js";

export interface MenuItem {
  readonly label: string;
  /** The command it runs. Empty for the journal, which asks for the text first. */
  readonly argv: readonly string[];
}

export const MENU: readonly MenuItem[] = [
  { label: "Get your Wrapped", argv: ["wrapped"] },
  { label: "Connect your repos", argv: ["connect", "git"] },
  { label: "Write a journal entry", argv: [] },
  { label: "Sync now", argv: ["sync"] },
  { label: "Status", argv: ["status"] },
];
const JOURNAL_INDEX = 2;

/** A key press as Node's readline reports it. */
export interface Key {
  readonly name?: string | undefined;
  readonly sequence?: string | undefined;
  readonly ctrl?: boolean | undefined;
}

export interface MenuStep {
  readonly selected: number;
  readonly done?: "choose" | "quit";
}

/** What one key press does: arrows (or j/k) move, a number picks, Enter chooses, q/Esc/Ctrl+C quits. */
export function menuKey(selected: number, key: Key, count: number = MENU.length): MenuStep {
  if (key.ctrl && key.name === "c") return { selected, done: "quit" };
  switch (key.name) {
    case "up":
    case "k":
      return { selected: (selected - 1 + count) % count };
    case "down":
    case "j":
    case "tab":
      return { selected: (selected + 1) % count };
    case "return":
    case "enter":
      return { selected, done: "choose" };
    case "escape":
    case "q":
      return { selected, done: "quit" };
  }
  const digit = Number(key.sequence);
  if (Number.isInteger(digit) && digit >= 1 && digit <= count) return { selected: digit - 1, done: "choose" };
  return { selected };
}

const HINT = "↑/↓ or 1-5 to choose, Enter to run, q to quit.";

function render(selected: number): string[] {
  return MENU.map((item, i) =>
    i === selected ? `  \x1b[7m› ${i + 1}. ${item.label}\x1b[0m` : `    ${i + 1}. ${item.label}`,
  );
}

/** Arrow-key menu in raw mode. Resolves to the chosen index, or null to quit. */
function pickWithKeys(): Promise<number | null> {
  const stdin = process.stdin;
  const out = process.stdout;
  let selected = 0;
  out.write(`${HINT}\n${render(selected).join("\n")}\n\x1b[?25l`);
  return new Promise((resolve) => {
    const finish = (value: number | null): void => {
      stdin.off("keypress", onKey);
      stdin.setRawMode(false);
      stdin.pause();
      out.write("\x1b[?25h");
      resolve(value);
    };
    const onKey = (_text: string | undefined, key: Key | undefined): void => {
      const step = menuKey(selected, key ?? { sequence: _text });
      selected = step.selected;
      if (step.done) {
        finish(step.done === "choose" ? selected : null);
        return;
      }
      out.write(`\x1b[${MENU.length}A${render(selected).map((l) => `\r\x1b[2K${l}`).join("\n")}\n`);
    };
    emitKeypressEvents(stdin);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.on("keypress", onKey);
  });
}

/**
 * The `saltus` (no arguments) menu. Returns the command to run, or null to quit.
 * Uses arrow keys in a terminal; with scripted answers (tests) or without raw mode it asks for a number.
 */
export async function runMenu(io: Io, deps: Deps): Promise<string[] | null> {
  let rl: ReturnType<typeof createInterface> | undefined;
  const ask = async (question: string): Promise<string> => {
    if (deps.ask) return deps.ask(question, deps.signal ?? new AbortController().signal);
    rl ??= createInterface({ input: process.stdin, output: process.stdout });
    return rl.question(question);
  };
  try {
    io.out("Saltus: what would you like to do?");
    let choice: number | null;
    const keys = !deps.ask && process.stdin.isTTY && typeof process.stdin.setRawMode === "function";
    if (keys) {
      choice = await pickWithKeys();
    } else {
      MENU.forEach((item, i) => io.out(`  ${i + 1}. ${item.label}`));
      const answer = (await ask(`Choose 1-${MENU.length} (Enter to quit): `)).trim();
      const n = Number(answer);
      choice = answer !== "" && Number.isInteger(n) && n >= 1 && n <= MENU.length ? n - 1 : null;
      if (choice === null && answer !== "") io.err("Not a menu number. Run saltus help to see every command.");
    }
    if (choice === null) return null;
    if (choice === JOURNAL_INDEX) {
      const text = (await ask("Journal entry: ")).trim();
      return text ? ["journal", text] : null;
    }
    return [...(MENU[choice]?.argv ?? [])];
  } finally {
    rl?.close();
  }
}
