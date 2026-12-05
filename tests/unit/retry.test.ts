import { describe, expect, it } from "vitest";
import { parseDuration, retryAfterMs, abortableSleep } from "../../src/server/providers/http";

describe("retryAfterMs", () => {
  it("reads retry-after seconds and caps the wait", () => {
    expect(retryAfterMs(new Headers({ "retry-after": "2" }))).toBe(2000);
    expect(retryAfterMs(new Headers({ "retry-after": "120" }), { capMs: 8000 })).toBe(8000);
  });

  it("reads an HTTP date retry-after", () => {
    const future = new Date(Date.now() + 3000).toUTCString();
    const value = retryAfterMs(new Headers({ "retry-after": future }), { capMs: 8000 });
    expect(value).toBeGreaterThan(1000);
    expect(value).toBeLessThanOrEqual(8000);
  });

  it("falls back to x-ratelimit-reset-requests and then a default", () => {
    expect(retryAfterMs(new Headers({ "x-ratelimit-reset-requests": "7.66s" }))).toBe(7660);
    expect(retryAfterMs(new Headers({}), { fallbackMs: 900 })).toBe(900);
  });

  it("ignores garbage and stays bounded", () => {
    expect(retryAfterMs(new Headers({ "retry-after": "soon" }), { fallbackMs: 1200 })).toBe(1200);
  });
});

describe("parseDuration", () => {
  it("parses Groq duration formats", () => {
    expect(parseDuration("2m59.56s")).toBe(179_560);
    expect(parseDuration("7.66s")).toBe(7660);
    expect(parseDuration("1.5m")).toBe(90_000);
    expect(parseDuration("250ms")).toBe(250);
    expect(parseDuration("nope")).toBeNull();
  });
});

describe("abortableSleep", () => {
  it("resolves after the delay", async () => {
    const started = performance.now();
    await abortableSleep(25);
    expect(performance.now() - started).toBeGreaterThanOrEqual(20);
  });

  it("rejects immediately when aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(abortableSleep(1000, controller.signal)).rejects.toThrow(/aborted/);
  });

  it("can be aborted mid-sleep", async () => {
    const controller = new AbortController();
    const pending = abortableSleep(5000, controller.signal);
    setTimeout(() => controller.abort(), 10);
    await expect(pending).rejects.toThrow(/aborted/);
  });
});
