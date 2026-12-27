import { describe, expect, it } from "vitest";
import { readChatLocation } from "../../src/web/chat/token";

describe("chat token location", () => {
  it("reads the fragment, and moves a path token into the fragment", () => {
    expect(readChatLocation("/c", "#abc.def")).toEqual({ token: "abc.def", redirect: null });
    expect(readChatLocation("/c/abc.def", "")).toEqual({ token: "abc.def", redirect: "/c#abc.def" });
    expect(readChatLocation("/c/old", "#new")).toEqual({ token: "new", redirect: "/c#new" });
    expect(readChatLocation("/c/", "")).toEqual({ token: "", redirect: null });
  });
});
