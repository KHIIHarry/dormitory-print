export const ordersPerPage = 10;

export function orderPage(params: URLSearchParams) {
  const page = Number(params.get("page"));
  return Number.isInteger(page) && page > 0 && page <= 2147483647 ? page : 1;
}

export function orderListQuery(search: string) {
  const params = new URLSearchParams(search);
  params.delete("cursor");
  params.set("page", String(orderPage(params)));
  params.set("limit", String(ordersPerPage));
  if (params.has("q")) params.set("q", params.get("q")!.trim());
  return "?" + params.toString();
}

// Reserve both ends. Near either edge spend the spare space on nearby pages.
export function pageNumbers(page: number, total: number, compact: boolean) {
  const size = compact ? 5 : 7;
  const range = (start: number, length: number) =>
    Array.from({ length }, (_, index) => start + index);
  if (total <= size) return range(1, total);
  if (page <= size - 3) return [...range(1, size - 2), "…", total];
  if (page >= total - size + 4)
    return [1, "…", ...range(total - size + 3, size - 2)];
  return [1, "…", ...range(compact ? page : page - 1, size - 4), "…", total];
}
