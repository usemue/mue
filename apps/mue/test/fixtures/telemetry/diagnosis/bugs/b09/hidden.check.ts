import { describe, expect, test } from "bun:test";
import { createApi } from "../../shopkit/src/api";
import { createApp } from "../../shopkit/src/app";
import { initials } from "../../shopkit/src/format";

const newApp = () => createApp({ api: createApi(0) });
const act = (data: Record<string, string> = {}, fields: Record<string, string> = {}) => ({ dataset: data, fields });

describe("initials", () => {
  test("extra whitespace", () => {
    expect(initials("Ana  Lima")).toBe("AL");
    expect(initials(" ben ortiz ")).toBe("BO");
    expect(initials("Ana\tLima")).toBe("AL");
  });

  test("saving a name with a double space", async () => {
    const app = newApp();
    await app.dispatch("sign-in", act({ user: "u1" }));
    await app.dispatch("save-profile", act({}, { name: "Ana  Lima", email: "ana@example.com" }));
    expect(app.render()).toContain('title="Ana  Lima">AL</span>');
  });
});
