type Item = {
  textContent: string | null;
  classList: { toggle(name: string, on: boolean): unknown };
};

type Block = Item & {
  querySelector(selector: string): { textContent: string | null } | null;
  querySelectorAll(selector: string): Iterable<Item>;
};

export function filterSettings(blocks: Iterable<Block>, query: string): string {
  const q = query.trim().toLowerCase();
  const matches = (element: { textContent: string | null } | null) =>
    !!element?.textContent?.toLowerCase().includes(q);
  let count = 0;
  for (const block of blocks) {
    const headingHit = matches(block.querySelector("h2"));
    const rows = [
      ...block.querySelectorAll(".setting-row, .task-models label"),
    ];
    let hits = 0;
    for (const row of rows) {
      const hit = headingHit || matches(row);
      row.classList.toggle("search-hidden", !!q && !hit);
      hits += hit ? 1 : 0;
    }
    if (!hits) {
      hits = matches(block) ? 1 : 0;
    }
    block.classList.toggle("search-hidden", !!q && !hits);
    count += hits;
  }
  if (!q) return "";
  if (!count) return "No settings match";
  return count === 1 ? "1 result" : `${count} results`;
}
