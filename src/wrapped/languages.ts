import path from "node:path";
import { OTHER_LANGUAGE, type LanguageName } from "./allowlist.js";

/** File extension (lowercase, no dot) per language. Every name here is in the server's LANGUAGES. */
const GROUPS: Readonly<Partial<Record<LanguageName, readonly string[]>>> = {
  TypeScript: ["ts", "tsx", "mts", "cts"],
  JavaScript: ["js", "jsx", "mjs", "cjs"],
  Python: ["py", "pyi", "ipynb"],
  Go: ["go"],
  Rust: ["rs"],
  Java: ["java"],
  Kotlin: ["kt", "kts"],
  Swift: ["swift"],
  "Objective-C": ["m", "mm"],
  Ruby: ["rb"],
  PHP: ["php"],
  "C#": ["cs"],
  C: ["c", "h"],
  "C++": ["cpp", "cc", "cxx", "hpp", "hh", "hxx"],
  Scala: ["scala"],
  Dart: ["dart"],
  Elixir: ["ex", "exs"],
  Erlang: ["erl"],
  Haskell: ["hs"],
  Lua: ["lua"],
  R: ["r"],
  SQL: ["sql"],
  Shell: ["sh", "bash", "zsh", "fish"],
  PowerShell: ["ps1", "psm1"],
  HTML: ["html", "htm"],
  CSS: ["css", "scss", "sass", "less"],
  Vue: ["vue"],
  Svelte: ["svelte"],
  Terraform: ["tf", "tfvars"],
  Zig: ["zig"],
  Clojure: ["clj", "cljs", "cljc"],
  "F#": ["fs", "fsi", "fsx"],
  Julia: ["jl"],
  Perl: ["pl", "pm"],
  Groovy: ["groovy"],
  Solidity: ["sol"],
  Astro: ["astro"],
  GraphQL: ["graphql", "gql"],
};

/** Docs and data formats: not languages, and not counted as "Other" either. */
const NOT_LANGUAGES: ReadonlySet<string> = new Set(["md", "mdx", "markdown", "json", "jsonc", "json5", "yml", "yaml", "toml"]);

export const EXTENSION_LANGUAGES: ReadonlyMap<string, LanguageName> = new Map(
  Object.entries(GROUPS).flatMap(([language, exts]) => (exts ?? []).map((ext) => [ext, language as LanguageName] as const)),
);

/** Lock files: generated, so their lines never count. */
export const LOCK_FILES: ReadonlySet<string> = new Set([
  "package-lock.json", "yarn.lock", "pnpm-lock.yaml", "bun.lockb", "cargo.lock", "poetry.lock",
  "pipfile.lock", "composer.lock", "gemfile.lock", "go.sum",
]);

/** Folders whose contents are generated or vendored, at any depth. */
export const GENERATED_DIRS: ReadonlySet<string> = new Set([
  "node_modules", "dist", "build", "out", "vendor", ".next", "coverage",
]);

/**
 * True for lock files, minified files and anything under a generated or vendored folder.
 * Their lines and files are not counted.
 */
export function isExcludedPath(file: string): boolean {
  const parts = file.replace(/\\/g, "/").toLowerCase().split("/");
  const name = parts.at(-1) ?? "";
  if (LOCK_FILES.has(name)) return true;
  if (name.endsWith(".min.js") || name.endsWith(".min.css")) return true;
  return parts.slice(0, -1).some((dir) => GENERATED_DIRS.has(dir));
}

/**
 * The server language for a changed file, or null if it is not a language at all
 * (Markdown, JSON, YAML, TOML). Unknown files are "Other".
 */
export function languageOf(file: string): LanguageName | null {
  const name = path.posix.basename(file.replace(/\\/g, "/")).toLowerCase();
  if (name === "dockerfile" || name.startsWith("dockerfile.") || name.endsWith(".dockerfile")) return "Dockerfile";
  if (name === "makefile" || name === "gnumakefile" || name.endsWith(".mk")) return "Makefile";
  const ext = path.posix.extname(name).slice(1);
  if (NOT_LANGUAGES.has(ext)) return null;
  return EXTENSION_LANGUAGES.get(ext) ?? OTHER_LANGUAGE;
}
