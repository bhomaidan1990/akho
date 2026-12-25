import { expect, it, vi } from "vitest";
import { getUrlContextItems } from "./URLContextProvider";

vi.mock("../../util/fetchFavicon", () => ({
  fetchFavicon: async () => undefined,
}));
vi.mock("node:dns/promises", () => ({
  lookup: async () => [{ address: "93.184.216.34" }],
}));

it("keeps the page title in model-visible URL content", async () => {
  const [item] = await getUrlContextItems(
    "https://example.com",
    async () =>
      new Response(
        "<title>Example Domain</title><h1>Example Domain</h1><p>Example text.</p>",
      ),
  );
  expect(item.content).toContain("Example Domain");
  expect(item.content).toContain("Example text.");
  expect(item.name).toBe("Example Domain");
});

it("gives the model no way to read local pages, but the user can", async () => {
  const fetchFn = vi.fn(async () => new Response("<p>local page</p>"));
  await expect(
    getUrlContextItems("http://localhost:3000", fetchFn),
  ).rejects.toThrow(/private or local/);
  expect(fetchFn).not.toHaveBeenCalled();
  const [item] = await getUrlContextItems(
    "http://localhost:3000",
    fetchFn,
    true,
  );
  expect(item.content).toContain("local page");
});

it("does not send a local URL to a hosted Firecrawl", async () => {
  vi.stubEnv("CONTINUE_FIRECRAWL_API_URL", "https://api.firecrawl.dev");
  const requested: string[] = [];

  await getUrlContextItems(
    "http://localhost:3000",
    async (url) => {
      requested.push(String(url));
      return new Response("<p>local page</p>");
    },
    true,
  );
  vi.unstubAllEnvs();

  expect(requested).toEqual(["http://localhost:3000/"]);
});

it("refuses binary content", async () => {
  await expect(
    getUrlContextItems(
      "https://example.com/a.zip",
      async () =>
        new Response("PK", { headers: { "content-type": "application/zip" } }),
    ),
  ).rejects.toThrow(/Cannot read application\/zip/);
});

it("reads the text of a linked PDF", async () => {
  const stream = "BT /F1 24 Tf 72 700 Td (Hello from a PDF) Tj ET";
  const pdf = `%PDF-1.4
1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj
2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj
3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >> endobj
4 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj
5 0 obj << /Length ${stream.length} >>
stream
${stream}
endstream
endobj
trailer << /Root 1 0 R >>
%%EOF`;
  const [item] = await getUrlContextItems(
    "https://example.com/files/paper.pdf",
    async () =>
      new Response(pdf, { headers: { "content-type": "application/pdf" } }),
  );
  expect(item.content).toContain("Hello from a PDF");
  expect(item.name).toBe("paper.pdf");
});

it("says when a page needs JavaScript instead of returning an empty shell", async () => {
  const load = (html: string) =>
    getUrlContextItems("https://example.com", async () => new Response(html));
  const [shell] = await load("<div id=app></div><script>render()</script>");
  expect(shell.content).toMatch(/without JavaScript/);
  const [short] = await load("<p>Short static page.</p>");
  expect(short.content).not.toMatch(/without JavaScript/);
});
