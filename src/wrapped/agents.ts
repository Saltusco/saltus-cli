import type { CoAuthor } from "../git/log.js";

export interface AiAgent {
  readonly name: string;
  /** Matched against the co-author's name and the part of the email before "@". */
  readonly namePatterns: readonly RegExp[];
  /** Matched against the co-author's email domain (exact or subdomain). */
  readonly domains: readonly string[];
}

/**
 * Known AI coding agents, recognised from Co-authored-by trailers.
 * Name patterns are deliberately strict so people who share a first name
 * with an agent (Claude, Devin) are not counted.
 */
export const AI_AGENTS: readonly AiAgent[] = [
  { name: "Claude", namePatterns: [/^claude( (code|opus|sonnet|haiku|fable)\b.*| \d.*)?$/i], domains: ["anthropic.com"] },
  { name: "Copilot", namePatterns: [/\bcopilot\b/i], domains: [] },
  { name: "Codex", namePatterns: [/\bcodex\b/i], domains: ["openai.com"] },
  { name: "Cursor", namePatterns: [/^cursor( agent)?$/i, /^cursoragent$/i], domains: ["cursor.com", "cursor.sh"] },
  { name: "Devin", namePatterns: [/\bdevin[- ]ai\b/i], domains: ["devin.ai", "cognition.ai"] },
  { name: "Gemini", namePatterns: [/\bgemini\b/i], domains: [] },
  { name: "Aider", namePatterns: [/^aider\b/i], domains: [] },
];

/** Returns the agent's name if this co-author is a known AI agent, else null. */
export function detectAgent(coAuthor: CoAuthor): string | null {
  const [local = "", domain = ""] = coAuthor.email.toLowerCase().split("@");
  for (const agent of AI_AGENTS) {
    if (agent.domains.some((d) => domain === d || domain.endsWith(`.${d}`))) return agent.name;
    if (agent.namePatterns.some((p) => p.test(coAuthor.name.trim()) || p.test(local))) return agent.name;
  }
  return null;
}
