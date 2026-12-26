import { describe, expect, it } from "vitest";
import { createRequestIds } from "../../src/web/console/request-id";

const fail = (status?: number) => async (id: string) => {
  throw Object.assign(new Error(id), status === undefined ? {} : { status });
};
const idOf = async (p: Promise<unknown>) => p.then(String, (e: Error) => e.message);

describe("one request id per form submission", () => {
  it("keeps the id while the answer is unknown, and takes a new one after a final answer", async () => {
    const send = createRequestIds();
    const lost = await idOf(send("a", fail()));
    expect(await idOf(send("a", fail(500)))).toBe(lost);
    expect(await idOf(send("a", async (id) => id))).toBe(lost);
    const next = await idOf(send("a", fail(409)));
    expect(next).not.toBe(lost);
    expect(await idOf(send("a", async (id) => id))).not.toBe(next);
  });

  it("a different submission has its own id", async () => {
    const send = createRequestIds();
    expect(await idOf(send("a", fail()))).not.toBe(await idOf(send("b", fail())));
  });
});
