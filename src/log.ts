import { redactString } from "./redact";

/**
 * Opt-in diagnostic log for reproducing sync problems.
 *
 * Lines are one-per-event and greppable, and every value passes through redaction, so
 * a log can be pasted into a bug report as-is.
 *
 * NEVER pass note plaintext, the passphrase or key material to this. Log paths, byte
 * counts and short hash prefixes — enough to explain a decision, never enough to
 * reconstruct a note. The whole point of the project is that note contents don't leave
 * the device, and a debug log is still leaving the device.
 */
export type LogSink = (line: string) => void;

/** Keeps the log copyable without letting it grow without bound. */
const MAX_LINES = 1000;

export class DebugLog {
  private buffer: string[] = [];

  constructor(
    private isEnabled: () => boolean,
    private getSecrets: () => readonly string[],
    private sink: LogSink = (line) => console.log(line)
  ) {}

  enabled(): boolean {
    return this.isEnabled();
  }

  event(name: string, detail?: Record<string, unknown>): void {
    if (!this.isEnabled()) return;
    this.write(`${name}${detail ? ` ${formatDetail(detail)}` : ""}`);
  }

  failure(name: string, e: unknown): void {
    if (!this.isEnabled()) return;
    const error = e instanceof Error ? e : new Error(String(e));
    this.write(`${name} error=${error.name} message=${quote(error.message)}`);
    if (error.stack) this.write(`  stack: ${error.stack.split("\n").slice(1, 4).join(" | ")}`);
  }

  private write(text: string): void {
    const line = `[Obsync ${timestamp()}] ${redactString(text, this.getSecrets())}`;
    this.buffer.push(line);
    if (this.buffer.length > MAX_LINES) this.buffer.shift();
    this.sink(line);
  }

  /** The captured log, for the "Copy debug log" command. */
  contents(): string {
    return this.buffer.join("\n");
  }

  clear(): void {
    this.buffer = [];
  }
}

function timestamp(): string {
  return new Date().toISOString().slice(11, 23);
}

function formatDetail(detail: Record<string, unknown>): string {
  return Object.entries(detail)
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => `${key}=${render(value)}`)
    .join(" ");
}

function render(value: unknown): string {
  if (typeof value === "string") return quote(value);
  if (Array.isArray(value)) return quote(value.join(","));
  return String(value);
}

function quote(value: string): string {
  return /[\s"]/.test(value) ? JSON.stringify(value) : value;
}

/** First 8 characters of a hash, enough to compare without being reversible. */
export function shortHash(hash: string | null | undefined): string {
  return hash ? hash.slice(0, 8) : "none";
}
