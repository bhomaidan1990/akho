import { Readability } from "@mozilla/readability";
import { JSDOM } from "jsdom";
import { NodeHtmlMarkdown } from "node-html-markdown";

import { BaseContextProvider } from "../";
import {
  ContextItem,
  ContextProviderDescription,
  ContextProviderExtras,
  FetchFunction,
} from "../../index.js";
import { readPdfText } from "../../tools/implementations/readPdf";
import { crawl4aiScrape, getWebReaderStatus } from "../../util/crawl4ai";
import { fetchFavicon } from "../../util/fetchFavicon";
import { firecrawlScrape, getFirecrawlConfig } from "../../util/firecrawl";
import { isPrivateHost, safeFetch } from "../../util/safeFetch";

class URLContextProvider extends BaseContextProvider {
  static description: ContextProviderDescription = {
    title: "url",
    displayTitle: "URL",
    description: "Reference a webpage at a given URL",
    type: "query",
  };

  async getContextItems(
    query: string,
    extras: ContextProviderExtras,
  ): Promise<ContextItem[]> {
    return await getUrlContextItems(query, extras.fetch, true);
  }
}

export default URLContextProvider;

async function readPage(
  url: URL,
  fetchFn: FetchFunction,
  allowPrivate: boolean,
): Promise<{ title?: string; markdown: string }> {
  const resp = await safeFetch(url, fetchFn, { allowPrivate });

  // Check if the response is not OK
  if (!resp.ok) {
    throw new Error(`HTTP ${resp.status} ${resp.statusText}`);
  }

  const contentType = resp.headers.get("content-type");
  if (contentType && /^application\/pdf\b/i.test(contentType)) {
    const text = await readPdfText(new Uint8Array(await resp.arrayBuffer()));
    if (!text) {
      throw new Error(
        `${url.href} is a PDF without text, for example a scan, so it cannot be read here`,
      );
    }
    return { title: url.pathname.split("/").pop(), markdown: text };
  }
  if (contentType && !/^text\/|html|xml|json/i.test(contentType)) {
    throw new Error(`Cannot read ${contentType} content from ${url.href}`);
  }

  const html = await resp.text();

  const dom = new JSDOM(html, { url: url.href });
  const { document } = dom.window;
  // Readability removes the heading and mutates its input. Preserve the
  // title in the text sent to the model, not only the GUI card's label.
  const article = new Readability(document.cloneNode(true) as Document).parse();
  const title = article?.title || document.title || url.pathname;
  const markdown = NodeHtmlMarkdown.translate(
    article?.content || document.body.innerHTML,
  );

  if (markdown.trim().length < 200 && document.querySelector("script")) {
    return {
      title,
      markdown: `${markdown}\n\nThis page shows almost no text without JavaScript. If browser tools are available, open it in Chrome and read it there.`,
    };
  }

  return { title, markdown };
}

async function readPaidPage(
  url: URL,
  fetchFn: FetchFunction,
): Promise<{ title?: string; markdown: string } | undefined> {
  if (
    !getWebReaderStatus().hasKey ||
    !/^https?:$/.test(url.protocol) ||
    url.username ||
    url.password ||
    (await isPrivateHost(url))
  ) {
    return undefined;
  }
  const markdown = await crawl4aiScrape(url, fetchFn);
  return markdown
    ? { title: /^#\s+(.+)$/m.exec(markdown)?.[1], markdown }
    : undefined;
}

export async function getUrlContextItems(
  query: string,
  fetchFn: FetchFunction,
  allowPrivate = false,
): Promise<ContextItem[]> {
  const url = new URL(query);
  let firecrawl = getFirecrawlConfig();
  if (firecrawl && (await isPrivateHost(url))) {
    if (!allowPrivate) {
      throw new Error(
        `${url.host} is a private or local address and cannot be fetched here`,
      );
    }
    if (!(await isPrivateHost(new URL(firecrawl.apiUrl)))) {
      firecrawl = undefined;
    }
  }
  const [icon, page] = await Promise.all([
    fetchFavicon(url, (iconUrl) =>
      safeFetch(iconUrl, fetchFn, {
        allowPrivate,
        timeoutMs: 5_000,
        maxBytes: 1_000_000,
      }),
    ),
    firecrawl
      ? firecrawlScrape(url.toString(), firecrawl, fetchFn)
      : readPaidPage(url, fetchFn).then(
          (page) => page ?? readPage(url, fetchFn, allowPrivate),
        ),
  ]);
  const markdown = page.markdown;
  const title = page.title || url.pathname;

  return [
    {
      icon,
      description: url.toString(),
      content: `# ${title}\n\n${markdown}`,
      name: title,
      uri: {
        type: "url",
        value: url.toString(),
      },
    },
  ];
}
