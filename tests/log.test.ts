import { describe, expect, it } from "vitest";
import { DebugLog, shortHash } from "../src/log";

const TOKEN = "github_pat_11ABCDEFG0abcdefghijklmnop";

function capture(enabled = true, secrets: string[] = [TOKEN]) {
  const lines: string[] = [];
  const log = new DebugLog(() => enabled, () => secrets, (line) => lines.push(line));
  return { log, lines };
}

describe("DebugLog", () => {
  it("writes nothing at all when disabled", () => {
    const { log, lines } = capture(false);
    log.event("cycle.start", { reason: "manual" });
    log.failure("cycle.failed", new Error("boom"));
    expect(lines).toEqual([]);
    expect(log.contents()).toBe("");
  });

  it("formats one greppable line per event", () => {
    const { log, lines } = capture();
    log.event("local.changed", { path: "Notes/Ideas.md", bytes: 42 });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^\[Obsync \d\d:\d\d:\d\d\.\d\d\d\] local\.changed /);
    expect(lines[0]).toContain("path=Notes/Ideas.md");
    expect(lines[0]).toContain("bytes=42");
  });

  it("redacts the token from event detail", () => {
    const { log, lines } = capture();
    log.event("cycle.fetched", { url: `https://${TOKEN}@github.com/you/v.git` });
    expect(lines[0]).not.toContain(TOKEN);
    expect(lines[0]).toContain("<redacted>");
  });

  it("redacts the token from a logged failure", () => {
    const { log, lines } = capture();
    log.failure("cycle.failed", new Error(`fetch https://${TOKEN}@github.com/x.git failed`));
    expect(log.contents()).not.toContain(TOKEN);
    expect(lines[0]).toContain("cycle.failed");
  });

  it("quotes values containing spaces so fields stay parseable", () => {
    const { log, lines } = capture();
    log.event("remote.apply", { path: "My Notes/a b.md", decision: "merged" });
    expect(lines[0]).toContain('path="My Notes/a b.md"');
    expect(lines[0]).toContain("decision=merged");
  });

  it("omits undefined values rather than printing them", () => {
    const { log, lines } = capture();
    log.event("cycle.commit", { commit: "abc", missing: undefined });
    expect(lines[0]).not.toContain("missing");
  });

  it("accumulates a copyable transcript", () => {
    const { log } = capture();
    log.event("one");
    log.event("two");
    expect(log.contents().split("\n")).toHaveLength(2);
    log.clear();
    expect(log.contents()).toBe("");
  });

  it("bounds the buffer so a long session cannot grow without limit", () => {
    const { log } = capture();
    for (let i = 0; i < 1200; i++) log.event("noise", { i });
    const lines = log.contents().split("\n");
    expect(lines.length).toBeLessThanOrEqual(1000);
    // The most recent events are the ones worth keeping.
    expect(lines[lines.length - 1]).toContain("i=1199");
  });
});

describe("shortHash", () => {
  it("truncates to a comparable prefix", () => {
    expect(shortHash("ba7816bf8f01cfea414140de5dae2223")).toBe("ba7816bf");
  });

  it("renders a missing hash as none", () => {
    expect(shortHash(undefined)).toBe("none");
    expect(shortHash(null)).toBe("none");
  });
});
