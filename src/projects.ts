import { INVITE_LINE } from "./invite.js";
import { randomUUID } from "node:crypto";
import { credentialsForApi } from "./auth/commands.js";
import { loadSyncCredential, syncCredentialStore } from "./auth/store.js";
import { localDay, parseDay } from "./info.js";
import { connectCommand } from "./sync/commands.js";
import { removeSchedule, targetFrom } from "./sync/schedule.js";
import { clean, reportFailure, requireKey, type Session } from "./sync/session.js";
import { parseSelection } from "./wrapped/authors.js";

interface SourceItem { external_id: string; label: string }
interface Source { service_name: string; selection: SourceItem[] }
interface Project {
  id: string;
  name: string;
  status: string;
  locked: boolean;
  sources: Source[];
  cadences: string[];
}
interface Activity {
  commits: number;
  pull_requests: number;
  active_repos: number;
  notes: {title: string; url: string; period_start: string}[];
  journal: {written_at: string; text: string}[];
}

async function request<T>(s: Session, path: string, body?: unknown, patch = false): Promise<T | null> {
  const key = await requireKey(s);
  if (!key) return null;
  const method = patch ? "PATCH" : body ? "POST" : "GET";
  // Generating a report waits for the model and can outlast an ordinary API call.
  const generating = path === "projects/request";
  if (generating) s.ctx.io.out("Writing your report…");
  const result = await s.ctx.api.request(method, "/api/v1/cli/" + path, {
    key, body, signal: s.signal, ...(generating ? { timeoutMs: 180_000 } : {}),
  });
  if (generating && !result.status) s.ctx.io.err("Check Notes before retrying. Your request may still finish.");
  if (result.status >= 200 && result.status < 300) return result.data as T;
  if (generating && result.status >= 500) {
    s.ctx.io.err((result.data as {detail?: string} | null)?.detail === "Model disabled in preview"
      ? "Note generation is disabled in this preview. No allowance was used."
      : "We couldn't generate your note right now. Please try again later.");
  } else if (generating && result.status === 402) {
    const detail = (result.data as {detail?: {historical?: boolean} | string} | null)?.detail;
    const old = typeof detail === "object" && detail?.historical;
    s.ctx.io.err(old
      ? "Free reports cover the last 12 months, and this period starts earlier."
      : "You've used this month's free report. You get another one next month.");
    s.ctx.io.err((old ? "To get this one" : "To get another now") + ", use credits at https://product.saltusco.com/request or run saltus pro.");
  } else if (result.status === 402) s.ctx.io.err(path === "projects" && body
    ? "Your Free plan includes one project. Run saltus pro to upgrade for unlimited projects."
    : "This action exceeds your plan allowance. Run saltus pro to review your plan.");
  else await reportFailure(s, result);
  return null;
}

async function pick(s: Session, labels: string[]): Promise<number> {
  labels.forEach((label, index) => s.ctx.io.out("  " + (index + 1) + ". " + clean(label)));
  const input = (await s.ask("Choose a number or press Enter to go back: ")).trim();
  const n = Number(input);
  return Number.isInteger(n) && n > 0 && n <= labels.length ? n : 0;
}

export async function disconnect(s: Session): Promise<number> {
  const { deps, api, store, io } = s.ctx;
  const background = await loadSyncCredential(deps.configDir, api.origin);
  const login = await credentialsForApi(s.ctx);
  const credential = background ?? login;
  if (!credential) {
    io.out("This computer has no saved connection.");
    return 0;
  }
  if (!s.canAsk || !await s.confirm("Disconnect this computer and stop uploads? Your history stays in Saltus. (y/N) ", false)) return 0;
  const res = await api.request("DELETE", "/api/v1/cli/computer", { key: credential.key, signal: s.signal });
  if (res.status !== 200 && res.status !== 401) {
    io.err("Could not confirm disconnection. Try again or revoke in Settings.");
    return 1;
  }
  if (background && login) {
    const end = await api.request("POST", "/api/v1/cli/logout", { key: login.key, signal: s.signal });
    if (end.status !== 200 && end.status !== 401) {
      io.err("Background access ended. Retry to finish signing out.");
      return 1;
    }
  }
  await syncCredentialStore(deps.configDir).clear();
  if (login) await store.clear();
  const removed = await removeSchedule(targetFrom(deps), true);
  await s.states.update(api.origin, state => { state.auto_sync = false; });
  io.out("Computer disconnected. Your saved work stays with the original account.");
  if (removed.problem) io.err(removed.problem);
  return 0;
}

/** Asks which period the report covers. Nobody types a date unless they want exact ones. */
async function reportDates(s: Session, now: number): Promise<[string, string, string] | null> {
  const { io } = s.ctx;
  const today = localDay(now);
  const year = Number(today.slice(0, 4));
  const choices: [string, string, string][] = [
    ["Last 7 days", localDay(now, -6), today],
    ["Last 30 days", localDay(now, -29), today],
    ["Last 90 days", localDay(now, -89), today],
    // In January "this year" is only days long, so offer the year that just ended.
    today.slice(5, 7) === "01" ? [`All of ${year - 1}`, `${year - 1}-01-01`, `${year - 1}-12-31`] : [`${year} so far`, `${year}-01-01`, today],
  ];
  io.out("What should the report cover?");
  choices.forEach(([label], i) => io.out(`  ${i + 1}. ${label}`));
  io.out(`  ${choices.length + 1}. Custom`);
  const answer = (await s.ask(`Choose 1-${choices.length + 1}: `)).trim();
  const picked = /^[1-9]$/.test(answer) ? choices[Number(answer) - 1] : undefined;
  if (picked) return [picked[1], picked[2], picked[0]];
  if (answer !== String(choices.length + 1)) {
    io.err(`Choose a number from 1 to ${choices.length + 1}.`);
    return null;
  }
  const from = (await s.ask("From (for example 2026-10-01): ")).trim();
  const to = (await s.ask("To (press Enter for today): ")).trim() || today;
  if (!parseDay(from) || !parseDay(to) || from > to) {
    io.err("Check the dates. Write them as year-month-day, for example 2026-10-01.");
    return null;
  }
  return [from, to, `${from} to ${to}`];
}

/** The report's opening: its first paragraph without headings, at most 300 characters, cut at a word. */
export function synopsis(content: string): string {
  const first = content.split("\n").map((line) => clean(line, 20000)).find((line) => line && !line.startsWith("#")) ?? "";
  const text = first.replace(/^[-*]\s+/, "").replace(/\*\*/g, "");
  return text.length <= 300 ? text : text.slice(0, 300).replace(/\s+\S*$/, "") + "…";
}

/** The backend's 24-hour link if it sent a genuine one, else the ordinary page, which asks for sign-in. */
function reportLink(result: { report_id: string; view_url?: unknown }): { url: string; open: boolean } {
  const view = result.view_url;
  if (typeof view === "string" && /^https:\/\/product\.saltusco\.com\/r\/[A-Za-z0-9_-]{43}$/.test(view)) return { url: view, open: true };
  return { url: "https://product.saltusco.com/reports/" + encodeURIComponent(result.report_id), open: false };
}

export async function requestNote(s: Session, project?: Project, print = false): Promise<number> {
  if (!s.canAsk) {
    s.ctx.io.err("Run saltus request in an interactive terminal to choose dates and confirm generation.");
    return 1;
  }
  const now = s.ctx.deps.now();
  const range = await reportDates(s, now);
  if (!range) return 1;
  const [from, to, label] = range;
  // The words change with the reader.
  s.ctx.io.out("");
  s.ctx.io.out("Who will read it?");
  s.ctx.io.out("  1. A client\n  2. Just me");
  const reader = (await s.ask("Choose 1 or 2: ")).trim();
  if (reader !== "1" && reader !== "2") {
    s.ctx.io.err("Choose 1 or 2.");
    return 1;
  }
  const tone = reader === "1" ? "formal" : "informal";
  if (!await s.confirm("Write your report for " + from + " to " + to + "? On Free this uses this month's report. (y/N) ", false)) return 0;
  const result = await request<{ content: string; report_id: string; view_url?: unknown }>(s, "projects/request", {
    start_date: from, end_date: to, project_id: project?.id, tone,
  });
  if (!result) return 1;
  const { io, deps } = s.ctx;
  const link = reportLink(result);
  io.out("");
  if (print) {
    // Line by line, as `saltus notes` does: clean() would join the paragraphs and bullets.
    for (const line of result.content.split("\n")) io.out(clean(line, 20000));
    io.out("");
    io.out("On the web: " + link.url);
    io.out("");
    io.out(INVITE_LINE);
    return 0;
  }
  io.out(`Your report is ready: ${label}`);
  io.out("");
  io.out("Quick summary:");
  io.out(synopsis(result.content));
  io.out("");
  io.out("This is only a short summary. Read the full report here:");
  io.out(link.url);
  io.out("");
  io.out(link.open
    ? "The link is private and works for 24 hours without signing in. Sign in there to download it as PDF or Word, or to share it."
    : "Sign in there to read it, download it as PDF or Word, or share it.");
  io.out("");
  io.out(INVITE_LINE);
  await deps.openUrl(link.url).catch(() => false);
  return 0;
}

async function sources(s: Session, project: Project): Promise<void> {
  const choice = await pick(s, ["Connect a folder", "Local Git", "GitHub"]);
  if (!choice) return;
  if (choice === 1 && await connectCommand(s, []) !== 0) return;
  const service = choice === 3 ? "github" : "cli";
  const data = await request<{ sources: {service_name: string; items: SourceItem[]}[] }>(s, "projects/sources");
  if (!data) return;
  const items = data.sources.find(source => source.service_name === service)?.items ?? [];
  const current = project.sources.find(source => source.service_name === service)?.selection ?? [];
  if (!items.length) {
    if (service === "github") {
      if (await s.confirm("No GitHub repositories available. Connect GitHub now? (y/N) ", false)) {
        const url = "https://product.saltusco.com/settings/integrations";
        if (!await s.ctx.deps.openUrl(url).catch(() => false)) s.ctx.io.out(url);
        s.ctx.io.out("Return to Manage sources after connecting GitHub.");
      }
    } else s.ctx.io.out("No Local Git repositories available. Choose Connect a folder to add one.");
    return;
  }
  items.forEach((item, i) => {
    const selected = current.some(entry => entry.external_id === item.external_id);
    s.ctx.io.out((selected ? "[x] " : "[ ] ") + (i + 1) + ". " + clean(item.label));
  });
  const answer = (await s.ask("New selection (1,3 or 2-4), none to clear, Enter to keep: ")).trim();
  if (!answer) return;
  const numbers = answer === "none" ? [] : parseSelection(answer, items.length, false);
  if (!numbers) return s.ctx.io.err("Invalid selection.");
  const selection = numbers.flatMap(i => items[i] ?? []);
  const provider = service === "cli" ? "Local Git" : "GitHub";
  const names = selection.map(i => clean(i.label)).join(", ");
  const question = !selection.length ? "Remove all " + provider + " repositories from " + clean(project.name)
    : current.length ? "Replace the " + provider + " selection for " + clean(project.name) + " with " + names
    : "Connect " + names + " to " + clean(project.name);
  if (!await s.confirm(question + "? (y/N) ", false)) return;
  const updated = await request<Project>(s, "projects/" + project.id + "/sources/" + service, { selection });
  if (updated) Object.assign(project, updated);
}

async function detail(s: Session, project: Project): Promise<void> {
  const path = "projects/" + encodeURIComponent(project.id);
  const { io } = s.ctx;
  for (;;) {
    io.out(clean(project.name) + " · " + clean(project.status) + (project.locked ? " · on hold" : ""));
    for (const src of project.sources.filter(item => ["github","cli"].includes(item.service_name))) io.out(clean((src.service_name === "cli" ? "Local Git" : "GitHub") + " · " + src.selection.map(i => i.label).join(", ")));
    const paused = project.status === "paused";
    const choice = await pick(s, ["Dashboard", "Notes", "Generate a note", "Journal", "Manage sources",
      "Reporting preferences", "Edit project", paused ? "Resume" : "Pause", "Back"]);
    if (!choice || choice === 9) return;
    if (choice === 1 || choice === 2 || choice === 4) {
      const data = await request<Activity>(s, path + "/activity");
      if (!data) return;
      if (choice === 1) io.out(clean("Last 30 days · " + data.commits + (data.commits === 1 ? " commit · " : " commits · ") + data.pull_requests + (data.pull_requests === 1 ? " PR · " : " PRs · ") + data.active_repos + (data.active_repos === 1 ? " active repo" : " active repos")));
      if (choice === 2) {
        if (!data.notes.length) io.out("No notes yet.");
        for (const note of data.notes) io.out(clean(note.period_start + " " + note.title + " " + note.url));
      }
      if (choice === 4) {
        for (const entry of data.journal) io.out(clean(entry.written_at + " " + entry.text, 2100));
        const text = (await s.ask("New project entry (Enter to go back): ")).trim();
        if (text && await request(s, "journal", { text, project_id: project.id, client_id: randomUUID(),
          written_at: new Date(s.ctx.deps.now()).toISOString() })) io.out("Entry saved.");
      }
      continue;
    }
    if (choice === 3) await requestNote(s, project);
    if (choice === 5) await sources(s, project);
    let updated: Project | null = null;
    if (choice === 6) {
      io.out("Currently " + clean(project.cadences.join(", ")));
      const answer = (await s.ask("Weekly, monthly, quarterly, annual (comma-separated): ")).trim().toLowerCase();
      if (answer) updated = await request<Project>(s, path, { cadences: [...new Set(answer.split(",").map(v => v.trim()))] }, true);
    }
    if (choice === 7) {
      const name = (await s.ask("New name (Enter to keep): ")).trim();
      const description = (await s.ask("New description (Enter to keep): ")).trim();
      if (name || description) updated = await request<Project>(s, path, { name: name || undefined, description: description || undefined }, true);
    }
    if (choice === 8 && await s.confirm("Change project status? (y/N) ", false)) {
      updated = await request<Project>(s, path + (paused ? "/resume" : "/pause"), {});
    }
    if (updated) Object.assign(project, updated);
  }
}

export async function projectsCommand(s: Session): Promise<number> {
  if (!s.canAsk) {
    s.ctx.io.err("Run saltus projects in an interactive terminal.");
    return 1;
  }
  for (;;) {
    const result = await request<{projects: Project[]}>(s, "projects");
    if (!result) return 1;
    const labels = result.projects.map(project => project.name + " · " + project.status);
    const choice = await pick(s, [...labels, "Create a project", "Back"]);
    if (!choice || choice === labels.length + 2) return 0;
    let project = result.projects[choice - 1];
    if (!project) {
      const name = (await s.ask("Project name: ")).trim();
      if (!name) continue;
      const description = (await s.ask("Description (optional): ")).trim();
      const created = await request<Project>(s, "projects", { name, description });
      if (!created) continue;
      project = created;
      await sources(s, project);
    }
    await detail(s, project);
  }
}
