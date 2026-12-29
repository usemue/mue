import { describe, expect, test } from "bun:test";
import { createApi } from "../../shopkit/src/api";
import { createApp } from "../../shopkit/src/app";

const newApp = () => createApp({ api: createApi(0) });
const act = (data: Record<string, string> = {}, fields: Record<string, string> = {}) => ({ dataset: data, fields });

describe("signing in from a protected page", () => {
  test("a signed-out visitor lands on the sign-in page, then where they wanted to go", async () => {
    const app = newApp();
    await app.navigate("#/orders");
    expect(app.store.get().route.name).toBe("signin");
    expect(app.store.get().route.query).toEqual({ next: "/orders" });
    await app.dispatch("sign-in", act({ user: "u2" }));
    expect(app.store.get().route.name).toBe("orders");
  });

  test("a signed-in visitor skips the sign-in page", async () => {
    const app = newApp();
    await app.dispatch("sign-in", act({ user: "u2" }));
    await app.navigate("#/signin?next=%2Forders");
    expect(app.store.get().route.name).toBe("orders");
  });
});
