import { Allotment, LayoutPriority, type AllotmentHandle } from "allotment";
import { createRef, useLayoutEffect, useRef } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";

export interface WorkspacePanes {
  explorer: HTMLElement;
  editor: HTMLElement;
  chat: HTMLElement;
}

export interface WorkspaceSplit {
  setExplorerVisible(visible: boolean): void;
  resizeChat(delta: number): void;
}

function Adopt({ node }: { node: HTMLElement }) {
  const host = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    host.current!.append(node);
  }, [node]);
  return <div ref={host} className="split-pane" />;
}

export function mountWorkspaceSplit(
  host: HTMLElement,
  panes: WorkspacePanes,
  explorerVisible: boolean,
): WorkspaceSplit {
  const root = createRoot(host);
  const handle = createRef<AllotmentHandle>();
  let showExplorer = explorerVisible;
  let sizes: number[] | undefined;
  const render = () => {
    if (!sizes) {
      if (host.clientWidth === 0) return;
      const explorer = Math.round(
        Math.min(300, Math.max(200, window.innerWidth * 0.17)),
      );
      const chat = Math.round(Math.min(580, window.innerWidth * 0.34));
      sizes = [
        explorer,
        host.clientWidth - (showExplorer ? explorer : 0) - chat,
        chat,
      ];
    }
    const [explorer, , chat] = sizes;
    flushSync(() =>
      root.render(
        <Allotment
          ref={handle}
          defaultSizes={sizes}
          proportionalLayout={false}
          separator={false}
        >
          <Allotment.Pane
            visible={showExplorer}
            minSize={160}
            preferredSize={explorer}
            priority={LayoutPriority.Low}
          >
            <Adopt node={panes.explorer} />
          </Allotment.Pane>
          <Allotment.Pane minSize={240} priority={LayoutPriority.High}>
            <Adopt node={panes.editor} />
          </Allotment.Pane>
          <Allotment.Pane
            minSize={320}
            preferredSize={chat}
            priority={LayoutPriority.Low}
          >
            <Adopt node={panes.chat} />
          </Allotment.Pane>
        </Allotment>,
      ),
    );
  };
  new ResizeObserver((_entries, observer) => {
    if (host.clientWidth === 0) return;
    observer.disconnect();
    render();
  }).observe(host);
  const paneWidth = (node: HTMLElement) => node.parentElement!.offsetWidth;
  return {
    setExplorerVisible(visible) {
      showExplorer = visible;
      render();
    },
    resizeChat(delta) {
      handle.current?.resize([
        showExplorer ? paneWidth(panes.explorer) : 0,
        paneWidth(panes.editor) - delta,
        paneWidth(panes.chat) + delta,
      ]);
    },
  };
}
