import { describe, expect, it } from "vitest";
import { requestOrder } from "../../web/src/api";

describe("requestOrder", () => {
  it("drops an older answer that lands after a newer one", () => {
    const o = requestOrder();
    const first = o.next(), second = o.next();
    expect(o.apply(second)).toBe(true);
    expect(o.apply(first)).toBe(false);
  });
  it("applies answers that land in order", () => {
    const o = requestOrder();
    const first = o.next(), second = o.next();
    expect(o.apply(first)).toBe(true);
    expect(o.apply(second)).toBe(true);
  });
  it("orders each key on its own", () => {
    const o = requestOrder();
    const a = o.next(), b = o.next();
    expect(o.apply(b, "deck|30")).toBe(true);
    expect(o.apply(a, "|91")).toBe(true);
    expect(o.apply(a, "deck|30")).toBe(false);
  });
});
