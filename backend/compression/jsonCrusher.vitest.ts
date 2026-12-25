import { describe, expect, it } from "vitest";

import { crushJson, JsonCrushOptions } from "./jsonCrusher";

const options: JsonCrushOptions = {
  targetChars: 4000,
  maxItems: 15,
  minTableRows: 2,
  opaqueStringChars: 256,
};

function decodeTable(value: any): any {
  if (Array.isArray(value)) return value.map(decodeTable);
  if (value && typeof value === "object") {
    if (
      Array.isArray(value._table) &&
      Array.isArray(value._rows) &&
      !("_omitted" in value)
    ) {
      return value._rows.map((row: unknown[]) =>
        Object.fromEntries(
          value._table.map((column: string, i: number) => [
            column,
            decodeTable(row[i]),
          ]),
        ),
      );
    }
    return Object.fromEntries(
      Object.entries(value).map(([key, child]) => [key, decodeTable(child)]),
    );
  }
  return value;
}

function users(count: number) {
  return Array.from({ length: count }, (_, i) => ({
    id: i,
    name: `user-${i}`,
    status: "active",
    latency_ms: 100 + (i % 7),
  }));
}

describe("crushJson", () => {
  it("ignores text that is not JSON", () => {
    expect(crushJson("hello world", options)).toBeUndefined();
    expect(crushJson("{ not json", options)).toBeUndefined();
    expect(crushJson("42", options)).toBeUndefined();
  });

  it("compacts pretty-printed JSON losslessly", () => {
    const data = { a: 1, nested: { b: [1, 2, 3], c: "x" } };
    const result = crushJson(JSON.stringify(data, null, 2), options)!;
    expect(JSON.parse(result)).toEqual(data);
  });

  it("encodes uniform object arrays as a table that decodes back exactly", () => {
    const data = { items: users(20) };
    const pretty = JSON.stringify(data, null, 2);
    const result = crushJson(pretty, { ...options, targetChars: 100_000 })!;
    const parsed = JSON.parse(result);
    expect(parsed.items._table).toEqual(["id", "name", "status", "latency_ms"]);
    expect(decodeTable(parsed)).toEqual(data);
    expect(result.length).toBeLessThan(JSON.stringify(data).length);
  });

  it("does not tabulate arrays whose objects differ in keys or key order", () => {
    const data = [
      { a: 1, b: 2 },
      { b: 2, a: 1 },
      { a: 1, b: 2 },
    ];
    expect(JSON.parse(crushJson(JSON.stringify(data), options)!)).toEqual(data);
  });

  it("keeps errors, structural outliers, numeric anomalies, first and last rows when over budget", () => {
    const rows = users(400);
    rows[137] = { ...rows[137], status: "error: upstream timeout" };
    rows[250].latency_ms = 9000;
    (rows[311] as any).retry_after = 30;
    const result = crushJson(JSON.stringify({ rows }), options)!;
    const parsed = JSON.parse(result).rows;
    const kept: number[] = Array.isArray(parsed)
      ? parsed
          .filter((item: any) => typeof item === "object")
          .map((item: any) => item.id)
      : parsed._rows.map((row: unknown[]) => row[0]);
    for (const index of [0, 1, 2, 137, 250, 311, 398, 399])
      expect(kept).toContain(index);
    expect(result).toContain("retry_after");
    expect(result).toContain("error: upstream timeout");
    expect(kept.length).toBeLessThan(60);
    expect(result.length).toBeLessThan(options.targetChars * 2);
  });

  it("keeps kept rows verbatim and in original order", () => {
    const rows = users(200);
    const parsed = JSON.parse(crushJson(JSON.stringify(rows), options)!);
    const indexes: number[] = parsed._rows.map((row: unknown[]) => row[0]);
    expect([...indexes].sort((a, b) => a - b)).toEqual(indexes);
    parsed._rows.forEach((row: unknown[]) => {
      const original = rows[row[0] as number];
      expect(row.slice(1)).toEqual(Object.values(original));
    });
  });

  it("marks omitted runs in arrays that cannot be tabulated", () => {
    const rows = Array.from({ length: 300 }, (_, i) => ({
      id: i,
      tags: [`t${i}`],
    }));
    const parsed = JSON.parse(crushJson(JSON.stringify(rows), options)!);
    expect(parsed[0]).toEqual(rows[0]);
    expect(parsed[parsed.length - 1]).toEqual(rows[299]);
    expect(
      parsed.some(
        (item: unknown) =>
          typeof item === "string" &&
          /^\[\.\.\. \d+ items omitted\]$/.test(item),
      ),
    ).toBe(true);
  });

  it("is deterministic", () => {
    const text = JSON.stringify({ rows: users(500) });
    expect(crushJson(text, options)).toBe(crushJson(text, options));
  });

  it("replaces large base64 blobs only when over budget", () => {
    const blob = "iVBORw0KGgo" + "A1b2C3d4".repeat(1000);
    const small = JSON.stringify({ image: blob.slice(0, 100) });
    expect(JSON.parse(crushJson(small, options)!).image).toBe(
      blob.slice(0, 100),
    );
    const parsed = JSON.parse(
      crushJson(JSON.stringify({ image: blob, rows: users(5) }), options)!,
    );
    expect(parsed.image).toMatch(/^<base64 data, [\d.]+ KB omitted>$/);
  });

  it("crushes JSON embedded in string values", () => {
    const inner = JSON.stringify({ rows: users(300) }, null, 2);
    const parsed = JSON.parse(
      crushJson(JSON.stringify({ text: inner }), options)!,
    );
    expect(JSON.parse(parsed.text).rows._omitted).toMatch(
      /of 300 rows omitted/,
    );
  });
});
