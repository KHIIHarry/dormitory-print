import { expect, it } from "vitest";
import { orderListQuery, pageNumbers } from "../src/lib/order-pagination";

it("keeps both ends and the current page, with gaps only between separated numbers", () => {
  for (const compact of [true, false]) {
    for (const total of [1, 2, 5, 6, 7, 8, 20, 127]) {
      for (let current = 1; current <= total; current++) {
        const items = pageNumbers(current, total, compact);
        expect(items[0]).toBe(1);
        expect(items.at(-1)).toBe(total);
        expect(items).toContain(current);
        expect(items.length).toBeLessThanOrEqual(compact ? 5 : 7);
        let previous = 0;
        items.forEach((value, index) => {
          if (typeof value !== "number") return;
          expect(value).toBeGreaterThan(previous);
          expect(items[index - 1] === "…").toBe(value > previous + 1);
          previous = value;
        });
      }
    }
  }
});

it("normalizes invalid page links without mixing cursor and page parameters", () => {
  const query = new URLSearchParams(
    orderListQuery("?page=-1&cursor=old&limit=30&q=%20abc%20"),
  );
  expect(Object.fromEntries(query)).toEqual({
    page: "1",
    limit: "10",
    q: "abc",
  });
});
