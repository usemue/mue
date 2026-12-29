import { describe, expect, test } from "bun:test";
import { createApi } from "../../shopkit/src/api";
import { createApp } from "../../shopkit/src/app";
import { destinationLabel } from "../../shopkit/src/orders";
import { money } from "../../shopkit/src/money";

const newApp = () => createApp({ api: createApi(0) });
const act = (data: Record<string, string> = {}, fields: Record<string, string> = {}) => ({ dataset: data, fields });

describe("order destinations", () => {
  test("labels", () => {
    const base = { id: "o-1", placedAt: 0, status: "delivered" as const, items: [], total: money(100) };
    // Any label a fix chooses for a digital order: shown, not "undefined", not the pickup one.
    const digital = destinationLabel({ ...base, method: "digital" });
    expect(typeof digital).toBe("string");
    expect(digital.trim().length).toBeGreaterThan(0);
    expect(digital).not.toContain("undefined");
    expect(digital).not.toBe("Store pickup");
    expect(destinationLabel({ ...base, method: "pickup" })).toBe("Store pickup");
    const shipTo = { line1: "1 Main St", city: "Salem", region: "OR", postal: "97301", country: "US" };
    expect(destinationLabel({ ...base, method: "standard", shipTo })).toBe("Salem, OR");
  });

  test("the order history page", async () => {
    const app = newApp();
    await app.dispatch("sign-in", act({ user: "u1" }));
    await app.navigate("#/orders");
    const html = app.render();
    expect(html).toContain("Store pickup");
    expect(html).toContain("Montréal, QC");
  });
});
