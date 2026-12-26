import { describe, expect, it } from "vitest";
import { chatLinkPath, createChatLink, DEFAULT_CHAT_LINK_TTL_MS, verifyChatLink } from "../../src/worker/chat/link";

// Obviously fake base64 32-byte secrets.
const SECRET = "dGVzdC1saW5rLWtleS0wMDAwMDAwMDAwMDAwMDAwMDA=";
const OTHER = "dGVzdC13ZWJoLWtleS0wMDAwMDAwMDAwMDAwMDAwMDA=";
const NOW = Date.parse("2026-12-23T10:00:00+05:30");
const REF = { tenantId: "tnt_synth_a", conversationId: "cv_AAAAAAAAAAAAAAAAAAAAAA" };

const b64url = (s: string) => Buffer.from(s).toString("base64url");
const mint = () => createChatLink(SECRET, REF, NOW + DEFAULT_CHAT_LINK_TTL_MS);
const flip = (s: string, i: number) => s.slice(0, i) + (s[i] === "A" ? "B" : "A") + s.slice(i + 1);

describe("signed chat links", () => {
  it("accepts a valid link and returns exactly what was signed", async () => {
    const r = await verifyChatLink(SECRET, await mint(), NOW);
    expect(r).toEqual({ ok: true, ...REF, expiresAt: NOW + DEFAULT_CHAT_LINK_TTL_MS });
  });

  it("is URL-safe and travels in the fragment, so it is never sent in a request line", async () => {
    const t = await mint();
    expect(t).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/);
    expect(chatLinkPath(t)).toBe(`/c#${t}`);
  });

  it("rejects a tampered payload (another conversation, or a later expiry)", async () => {
    const [, sig] = (await mint()).split(".");
    for (const forged of [
      [1, REF.tenantId, "cv_BBBBBBBBBBBBBBBBBBBBBB", NOW + DEFAULT_CHAT_LINK_TTL_MS],
      [1, REF.tenantId, REF.conversationId, NOW + 10 * DEFAULT_CHAT_LINK_TTL_MS],
    ]) {
      expect(await verifyChatLink(SECRET, `${b64url(JSON.stringify(forged))}.${sig}`, NOW)).toEqual({ ok: false, code: "LINK_INVALID" });
    }
  });

  it("rejects a link re-targeted at a different tenant", async () => {
    const [, sig] = (await mint()).split(".");
    const forged = b64url(JSON.stringify([1, "tnt_synth_b", REF.conversationId, NOW + DEFAULT_CHAT_LINK_TTL_MS]));
    expect(await verifyChatLink(SECRET, `${forged}.${sig}`, NOW)).toEqual({ ok: false, code: "LINK_INVALID" });
  });

  it("rejects a tampered signature at every position, including the last character", async () => {
    const t = await mint();
    const dot = t.indexOf(".");
    for (const i of [dot + 1, dot + 20, t.length - 1]) {
      expect((await verifyChatLink(SECRET, flip(t, i), NOW)).ok).toBe(false);
    }
  });

  it("rejects a link signed with another secret, and malformed input", async () => {
    expect((await verifyChatLink(OTHER, await mint(), NOW)).ok).toBe(false);
    for (const bad of ["", "a", "a.b", "..", `${await mint()}.x`, "x".repeat(5000)]) {
      expect(await verifyChatLink(SECRET, bad, NOW)).toEqual({ ok: false, code: "LINK_INVALID" });
    }
  });

  it("expires at its expiry instant", async () => {
    const t = await mint();
    expect((await verifyChatLink(SECRET, t, NOW + DEFAULT_CHAT_LINK_TTL_MS - 1)).ok).toBe(true);
    expect(await verifyChatLink(SECRET, t, NOW + DEFAULT_CHAT_LINK_TTL_MS)).toEqual({ ok: false, code: "LINK_EXPIRED" });
  });

  it("refuses to sign or verify with a missing or short secret", async () => {
    await expect(createChatLink("", REF, NOW)).rejects.toThrow();
    await expect(createChatLink("c2hvcnQ=", REF, NOW)).rejects.toThrow();
    await expect(verifyChatLink("", await mint(), NOW)).rejects.toThrow();
  });
});
