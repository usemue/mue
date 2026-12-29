import { afterEach, describe, expect, test } from "bun:test";
import { createApi } from "../../shopkit/src/api";
import { createApp } from "../../shopkit/src/app";

const newApp = () => createApp({ api: createApi(0) });
afterEach(() => {
  delete (globalThis as { __SHOPKIT_FLAGS__?: unknown }).__SHOPKIT_FLAGS__;
});

describe("compare-at prices", () => {
  test("a product without one", async () => {
    (globalThis as { __SHOPKIT_FLAGS__?: unknown }).__SHOPKIT_FLAGS__ = { compareAtPricing: true };
    const app = newApp();
    await app.navigate("#/product/B2");
    const html = app.render();
    expect(html).toContain('<span class="price">$45.00</span>');
    expect(html).not.toContain('class="was"');
  });

  test("a product with one", async () => {
    (globalThis as { __SHOPKIT_FLAGS__?: unknown }).__SHOPKIT_FLAGS__ = { compareAtPricing: true };
    const app = newApp();
    await app.navigate("#/product/A1");
    expect(app.render()).toContain('<em class="off">-14%</em>');
  });
});
