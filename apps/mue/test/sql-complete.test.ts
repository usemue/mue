import { expect, test } from "bun:test";
import { accept, complete, tablesInStatement, type SchemaTable } from "../src/web/sql-complete.ts";

const tables: SchemaTable[] = [
  { schema: "public", name: "users", columns: [{ name: "id", type: "integer", pk: true }, { name: "email", type: "text", masked: true }, { name: "name", type: "text" }] },
  { schema: "public", name: "orders", columns: [{ name: "id", type: "integer", pk: true }, { name: "user_id", type: "integer" }, { name: "total", type: "integer" }] },
  { schema: "billing", name: "invoices", columns: [{ name: "id", type: "integer" }, { name: "amount", type: "numeric" }] },
];
const at = (sql: string, explicit = false) => complete(sql, sql.length, tables, "public", explicit);
const labels = (sql: string, explicit = false) => at(sql, explicit)?.items.map((i) => i.label) ?? [];

test("tables after FROM and JOIN, other schemas qualified", () => {
  expect(labels("select * from ")).toEqual([]);
  expect(labels("select * from ", true)).toEqual(["users", "orders", "billing.invoices"]);
  expect(labels("select * from or")).toEqual(["orders"]);
  expect(labels("select * from users u join inv")).toEqual(["billing.invoices"]);
});

test("columns of a table or alias after a dot, hidden ones flagged", () => {
  const sql = "select * from users u where u.";
  expect(labels(sql)).toEqual(["id", "email", "name"]);
  expect(at(sql)!.items.find((i) => i.label === "email")!.detail).toContain("hidden");
  expect(labels("select * from orders where orders.to")).toEqual(["total"]);
  expect(labels("select * from billing.")).toEqual(["invoices"]);
});

test("columns of mentioned tables first, then keywords in the case being typed", () => {
  const sql = "select * from orders where us";
  expect(labels(sql)[0]).toBe("user_id");
  expect(labels("sel")).toContain("select");
  expect(labels("SEL")).toContain("SELECT");
  expect(labels("select * from users wh")).toContain("where");
  expect(labels("select count(*) from users where name = 'fr")).toEqual([]); // in a string
});

test("accepting replaces the whole word around the caret", () => {
  const sql = "select tot from orders";
  const c = complete(sql, 10, tables, "public")!;
  expect(c.items[0]!.label).toBe("total");
  expect(accept(sql, c, c.items[0]!)).toEqual({ text: "select total from orders", caret: 12 });
});

test("aliases are read from the statement", () => {
  const m = tablesInStatement("select * from users as u left join orders o on o.user_id = u.id", tables, "public");
  expect(m.get("u")!.name).toBe("users");
  expect(m.get("o")!.name).toBe("orders");
});
