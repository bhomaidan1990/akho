import { getDocument, PDFWorker } from "pdfjs-dist";

const assets = new URL("./pdfjs/", location.href).href;
let worker: PDFWorker | undefined;

export function renderPdf(
  host: HTMLElement,
  data: Uint8Array,
  label: string,
): () => void {
  worker ??= PDFWorker.create({ port: new Worker("./pdf.worker.js") });
  const task = getDocument({
    data: data.slice(),
    worker,
    cMapUrl: `${assets}cmaps/`,
    cMapPacked: true,
    standardFontDataUrl: `${assets}standard_fonts/`,
    wasmUrl: `${assets}wasm/`,
  });
  const meta = document.createElement("p");
  meta.className = "muted";
  meta.textContent = label;
  const pages = document.createElement("div");
  pages.className = "pdf-pages";
  host.replaceChildren(meta, pages);
  const renderPage = async (slot: HTMLElement) => {
    const doc = await task.promise;
    const page = await doc.getPage(Number(slot.dataset.page));
    const unscaled = page.getViewport({ scale: 1 });
    const viewport = page.getViewport({
      scale: (slot.clientWidth * devicePixelRatio) / unscaled.width,
    });
    const canvas = document.createElement("canvas");
    canvas.width = Math.ceil(viewport.width);
    canvas.height = Math.ceil(viewport.height);
    slot.style.aspectRatio = `${unscaled.width} / ${unscaled.height}`;
    await page.render({ canvas, viewport }).promise;
    slot.replaceChildren(canvas);
  };
  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        observer.unobserve(entry.target);
        const slot = entry.target as HTMLElement;
        renderPage(slot).catch((error: Error) => {
          slot.textContent = `Page ${slot.dataset.page} cannot be shown: ${error.message}`;
        });
      }
    },
    { root: host, rootMargin: "100% 0px" },
  );
  task.promise.then(
    async (doc) => {
      const first = (await doc.getPage(1)).getViewport({ scale: 1 });
      for (let number = 1; number <= doc.numPages; number++) {
        const slot = document.createElement("div");
        slot.className = "pdf-page";
        slot.dataset.page = String(number);
        slot.style.aspectRatio = `${first.width} / ${first.height}`;
        pages.append(slot);
        observer.observe(slot);
      }
      meta.textContent = `${label} · ${doc.numPages} pages`;
    },
    (error: Error) => {
      meta.textContent = `${label} cannot be shown: ${error.message}`;
    },
  );
  return () => {
    observer.disconnect();
    void task.destroy();
    host.replaceChildren();
  };
}
