import { describe, expect, it } from "vitest";
import { when } from "../../web/src/format";

const local = (year: number, month: number, day: number, hour = 0, minute = 0) => new Date(year, month - 1, day, hour, minute).getTime();

describe("when", () => {
  it("uses local calendar days and 24-hour time", () => {
    const now = local(2026, 12, 14, 8, 5);
    expect(when(local(2026, 12, 14, 8), now)).toBe("Today 08:00");
    expect(when(local(2026, 12, 13, 18), now)).toBe("Yesterday 18:00");
    expect(when(local(2026, 12, 12, 23, 59), now)).toBe("2 days ago");
  });

  it("uses relative days through six days, then a short date", () => {
    const now = local(2026, 12, 14, 8);
    expect(when(local(2026, 12, 8, 11), now)).toBe("6 days ago");
    expect(when(local(2026, 12, 7, 11), now)).toBe("7 Dec");
  });

  it("includes the year for another year", () => {
    expect(when(local(2025, 12, 12, 9), local(2026, 12, 14, 8))).toBe("12 Dec 2025");
  });
});
