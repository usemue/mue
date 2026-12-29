import { describe as group, expect, test } from "bun:test";
import { describe, parseSimple, toCron, workflowName } from "../src/web/workflow-schedule.ts";

group("workflow schedule form", () => {
  test("times and days round-trip through cron", () => {
    expect(toCron({ times: ["09:00", "21:00"], days: [0, 1, 2, 3, 4, 5, 6] })).toBe("0 9,21 * * *");
    expect(toCron({ times: ["09:00", "15:00", "21:00"], days: [1, 2, 3, 4, 5] })).toBe("0 9,15,21 * * 1-5");
    const mixed = toCron({ times: ["15:30", "09:00"], days: [1, 3] });
    expect(mixed).toEqual(["0 9 * * 1,3", "30 15 * * 1,3"]);
    expect(parseSimple(mixed)).toEqual({ times: ["09:00", "15:30"], days: [1, 3] });
    expect(parseSimple("30 7 * * 1-5")).toEqual({ times: ["07:30"], days: [1, 2, 3, 4, 5] });
    expect(parseSimple("0 8 * * 7")).toEqual({ times: ["08:00"], days: [0] });
  });

  test("what the form cannot show stays raw cron", () => {
    expect(parseSimple("*/15 * * * *")).toBeNull();
    expect(parseSimple("0 9 1 * *")).toBeNull();
    expect(parseSimple(["0 9 * * 1", "0 9 * * 2"])).toBeNull(); // different days per time
    expect(describe("*/15 * * * *", "UTC")).toBe("cron */15 * * * * (UTC)");
    expect(describe("0 9,21 * * *", "America/Toronto")).toBe("Every day at 09:00, 21:00 (America/Toronto)");
    expect(describe("0 9 * * 1-5", "UTC")).toBe("Mon–Fri at 09:00 (UTC)");
    expect(describe("0 9 * * 1-3,5", "UTC")).toBe("Mon–Wed, Fri at 09:00 (UTC)");
    expect(describe("0 9 * * 1,3", "UTC")).toBe("Mon, Wed at 09:00 (UTC)");
    expect(workflowName("Daily scout {{date}}")).toBe("Daily scout");
  });
});
