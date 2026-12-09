const GROUPS: Record<string, readonly string[]> = {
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
  Markdown: ["md", "mdx"],
  JSON: ["json"],
  YAML: ["yml", "yaml"],
  TOML: ["toml"],
  Terraform: ["tf"],
};

/** File extension (lowercase, no dot) → language. */
export const EXTENSION_LANGUAGES: ReadonlyMap<string, string> = new Map(
  Object.entries(GROUPS).flatMap(([language, exts]) => exts.map((ext) => [ext, language] as const)),
);

export function languageOf(extension: string): string {
  return EXTENSION_LANGUAGES.get(extension.toLowerCase()) ?? "Other";
}
