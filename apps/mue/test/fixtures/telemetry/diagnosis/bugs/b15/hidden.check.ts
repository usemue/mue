import { describe, expect, test } from "bun:test";
import { createApi } from "../../shopkit/src/api";
import { createApp } from "../../shopkit/src/app";
import { formatDate } from "../../shopkit/src/format";

const newApp = () => createApp({ api: createApi(0) });
const act = (data: Record<string, string> = {}, fields: Record<string, string> = {}) => ({ dataset: data, fields });

describe("dates", () => {
  test("month names", () => {
    expect(formatDate(Date.UTC(2026, 0, 5))).toBe("Jan 5, 2026");
    expect(formatDate(Date.UTC(2025, 11, 14, 15))).toBe("Dec 14, 2025");
  });

  test("the order history", async () => {
    const app = newApp();
    await app.dispatch("sign-in", act({ user: "u1" }));
    await app.navigate("#/orders");
    expect(app.render()).toContain("Dec 14, 2025");
  });
});
