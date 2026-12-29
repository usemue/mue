import { afterEach, describe, expect, test } from "bun:test";
import { createApi } from "../../shopkit/src/api";
import { createApp } from "../../shopkit/src/app";

const newApp = () => createApp({ api: createApi(0) });
afterEach(() => {
  delete (globalThis as { __SHOPKIT_FLAGS__?: unknown }).__SHOPKIT_FLAGS__;
});

describe("review highlights", () => {
  test("a product without reviews", async () => {
    (globalThis as { __SHOPKIT_FLAGS__?: unknown }).__SHOPKIT_FLAGS__ = { reviewSnippets: true };
    const app = newApp();
    await app.navigate("#/product/C2");
    const html = app.render();
    expect(html).toContain("No reviews yet.");
    expect(html).not.toContain("highlight");
  });

  test("a product with reviews shows the top one", async () => {
    (globalThis as { __SHOPKIT_FLAGS__?: unknown }).__SHOPKIT_FLAGS__ = { reviewSnippets: true };
    const app = newApp();
    await app.navigate("#/product/B2");
    expect(app.render()).toContain('<blockquote class="highlight">“The spout gives real control');
  });
});
