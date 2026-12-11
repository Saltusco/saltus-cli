// Mirrors the server's allowlists for Saltus Wrapped (schema_version 1).
// test/parity.test.ts checks these against the server's copy when it is available.

export const WRAPPED_YEAR = 2026;
export const SCHEMA_VERSION = 1;

export const MAX_TOTAL_COMMITS = 100_000;
export const MAX_DAILY = 2000;
export const MAX_LINES = 50_000_000;
export const MAX_LANGUAGES = 40;
export const MAX_TOP_WORDS = 3;
export const MAX_REPOS = 1000;
export const MAX_LANGUAGE_FILES = 10_000_000;

/** Languages the server accepts. Markdown, JSON, YAML and TOML are deliberately not languages. */
export const LANGUAGES = [
  "TypeScript", "JavaScript", "Python", "Go", "Rust", "Java", "Kotlin", "Swift", "Objective-C", "Ruby",
  "PHP", "C#", "C", "C++", "Scala", "Dart", "Elixir", "Erlang", "Haskell", "Lua", "R", "SQL", "Shell",
  "PowerShell", "HTML", "CSS", "Vue", "Svelte", "Terraform", "Zig", "Clojure", "F#", "Julia", "Perl",
  "Groovy", "Solidity", "Astro", "GraphQL", "Dockerfile", "Makefile", "Other",
] as const;

export type LanguageName = (typeof LANGUAGES)[number];
export const OTHER_LANGUAGE: LanguageName = "Other";

/** Words never counted as top words. */
export const STOP_WORDS: ReadonlySet<string> = new Set([
  "a", "about", "after", "again", "all", "also", "am", "an", "and", "any", "are", "as", "at", "be", "been",
  "before", "being", "but", "by", "can", "could", "did", "do", "does", "done", "for", "from", "get", "got",
  "had", "has", "have", "he", "her", "here", "his", "how", "i", "if", "in", "into", "is", "it", "its",
  "just", "may", "me", "more", "most", "my", "no", "not", "now", "of", "off", "on", "once", "one", "only",
  "or", "other", "our", "out", "over", "own", "same", "she", "should", "so", "some", "still", "such", "than",
  "that", "the", "their", "them", "then", "there", "these", "they", "this", "those", "through", "to", "too",
  "two", "under", "until", "up", "us", "very", "via", "was", "we", "were", "what", "when", "where", "which",
  "while", "who", "why", "will", "with", "would", "yet", "you", "your",
]);

/** The only words that can be top words: neutral developer words. */
export const WORDS: readonly string[] = [
  "add", "added", "adding", "adds", "adjust", "allow", "apply", "bump", "bumped", "build", "change",
  "changed", "changes", "check", "clean", "cleanup", "configure", "convert", "create", "created", "debug",
  "delete", "deleted", "deploy", "deployed", "disable", "display", "downgrade", "draft", "drop", "enable",
  "ensure", "extract", "fetch", "fix", "fixed", "fixes", "fixing", "format", "handle", "hide", "implement",
  "implemented", "improve", "improved", "improvement", "improvements", "init", "initial", "install", "lint",
  "load", "make", "merge", "merged", "migrate", "migrated", "move", "moved", "optimize", "parse", "patch",
  "pin", "polish", "prepare", "prevent", "publish", "refactor", "refactored", "release", "remove", "removed",
  "rename", "renamed", "render", "replace", "reset", "restore", "retry", "revert", "reverted", "rewrite",
  "run", "save", "ship", "show", "simplify", "skip", "split", "start", "stop", "support", "sync", "test",
  "tested", "tests", "toggle", "track", "tweak", "update", "updated", "updates", "upgrade", "use",
  "validate", "verify", "wip", "wrap", "account", "accounts", "admin", "alert", "alerts", "analytics", "api",
  "app", "apps", "assets", "audio", "auth", "avatar", "backend", "backup", "badge", "banner", "billing",
  "blog", "branch", "branches", "bucket", "bug", "bugs", "button", "buttons", "cache", "caching", "calendar",
  "card", "cards", "cart", "chart", "charts", "chat", "checkout", "cli", "client", "clients", "color",
  "colors", "command", "commands", "comment", "comments", "commit", "commits", "component", "components",
  "config", "configuration", "content", "context", "cookie", "cookies", "copy", "count", "counts", "coupon",
  "cron", "css", "currency", "dashboard", "data", "database", "date", "dates", "db", "default", "defaults",
  "dependencies", "dependency", "deps", "design", "desktop", "dialog", "docs", "domain", "download",
  "editor", "email", "emails", "endpoint", "endpoints", "env", "environment", "error", "errors", "event",
  "events", "export", "feature", "features", "feed", "feedback", "field", "fields", "file", "files",
  "filter", "filters", "flag", "flags", "flow", "font", "footer", "form", "forms", "frontend", "goal",
  "goals", "graph", "header", "health", "helper", "helpers", "home", "hook", "hooks", "hotfix", "icon",
  "icons", "image", "images", "import", "index", "input", "integration", "integrations", "interface",
  "invite", "invites", "invoice", "job", "jobs", "json", "layout", "lib", "library", "limit", "limits",
  "link", "links", "list", "lists", "loader", "loading", "locale", "logging", "login", "logo", "logout",
  "logs", "map", "maps", "markdown", "member", "members", "memory", "menu", "message", "messages",
  "metadata", "metrics", "middleware", "migration", "migrations", "mobile", "modal", "mode", "model",
  "models", "module", "modules", "monitoring", "navbar", "navigation", "note", "notes", "notification",
  "notifications", "onboarding", "option", "options", "order", "orders", "package", "packages", "page",
  "pages", "pagination", "password", "payment", "payments", "performance", "permissions", "pipeline", "plan",
  "plans", "plugin", "plugins", "post", "posts", "preview", "pricing", "product", "products", "profile",
  "project", "projects", "props", "query", "queries", "queue", "readme", "redirect", "releases", "report",
  "reports", "request", "requests", "response", "responsive", "role", "roles", "route", "router", "routes",
  "routing", "schedule", "scheduler", "schema", "script", "scripts", "search", "security", "seo", "server",
  "service", "services", "session", "sessions", "settings", "setup", "share", "sharing", "sidebar", "signup",
  "sitemap", "slug", "sort", "sorting", "spacing", "state", "stats", "status", "storage", "store", "streak",
  "style", "styles", "subscription", "table", "tables", "tag", "tags", "team", "teams", "template",
  "templates", "text", "theme", "timeout", "timezone", "toast", "token", "tokens", "tooltip", "total",
  "totals", "translation", "translations", "type", "types", "typo", "typos", "ui", "upload", "uploads",
  "url", "urls", "user", "users", "util", "utils", "validation", "value", "values", "variables", "version",
  "versions", "video", "webhook", "webhooks", "widget", "worker", "workers", "workflow", "workflows",
  "workspace", "ai", "prompt", "prompts", "agent", "agents", "llm", "landing", "hero", "faq", "privacy",
  "terms", "angular", "aws", "azure", "babel", "bitbucket", "bun", "cargo", "cloudflare", "cypress", "deno",
  "discord", "django", "docker", "eslint", "expo", "fastapi", "figma", "firebase", "flask", "flutter", "gcp",
  "git", "github", "gitlab", "golang", "gradle", "graphql", "helm", "heroku", "html", "java", "javascript",
  "jest", "jira", "kotlin", "kubernetes", "laravel", "maven", "mongodb", "mysql", "netlify", "nextjs",
  "nginx", "node", "npm", "postgres", "prettier", "prisma", "pytest", "python", "rails", "react", "redis",
  "ruby", "rust", "sentry", "slack", "spring", "sqlite", "storybook", "stripe", "supabase", "svelte",
  "swift", "tailwind", "terraform", "typescript", "vercel", "vite", "vue", "webpack", "yarn",
];

export const WORD_SET: ReadonlySet<string> = new Set(WORDS);
