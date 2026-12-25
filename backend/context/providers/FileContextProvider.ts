import ignore from "ignore";
import { BaseContextProvider } from "../";
import {
  ContextItem,
  ContextProviderDescription,
  ContextProviderExtras,
  ContextSubmenuItem,
  LoadSubmenuItemsArgs,
} from "../../";
import {
  defaultIgnoreFileAndDir,
  isSecurityConcern,
} from "../../indexing/ignore";
import { walkDirs } from "../../indexing/walkDir";
import {
  hasPdfExtension,
  readPdfPages,
} from "../../tools/implementations/readPdf";
import {
  getShortestUniqueRelativeUriPaths,
  getUriDescription,
  getUriPathBasename,
} from "@continuedev/shared/util/uri";

const MAX_SUBMENU_ITEMS = 10_000;

class FileContextProvider extends BaseContextProvider {
  static description: ContextProviderDescription = {
    title: "file",
    displayTitle: "Files",
    description: "Type to search",
    type: "submenu",
  };

  async getContextItems(
    query: string,
    extras: ContextProviderExtras,
  ): Promise<ContextItem[]> {
    // Assume the query is a filepath
    const fileUri = query.trim();
    const { relativePathOrBasename, last2Parts, baseName } = getUriDescription(
      fileUri,
      await extras.ide.getWorkspaceDirs(),
    );

    if (hasPdfExtension(fileUri)) {
      const afterName = extras.fullInput.split(baseName)[1] ?? "";
      const range = /^\s*,?\s*pages?\s+(\d+)(?:\s*(?:-|to)\s*(\d+))?/i.exec(
        afterName,
      );
      const firstPage = Math.max(Number(range?.[1] ?? 1), 1);
      const [item] = await readPdfPages(
        extras.ide,
        { uri: fileUri, displayPath: relativePathOrBasename },
        extras.config,
        firstPage,
        range ? Number(range[2] ?? firstPage) : undefined,
        false,
      );
      return [
        {
          ...item,
          content: `PDF file ${relativePathOrBasename}:\n\n${item.content}`,
        },
      ];
    }

    const content = await extras.ide.readFile(fileUri);

    return [
      {
        name: baseName,
        description: last2Parts,
        content: `\`\`\`${relativePathOrBasename}\n${content}\n\`\`\``,
        uri: {
          type: "file",
          value: fileUri,
        },
      },
    ];
  }

  async loadSubmenuItems(
    args: LoadSubmenuItemsArgs,
  ): Promise<ContextSubmenuItem[]> {
    const workspaceDirs = await args.ide.getWorkspaceDirs();
    const results = await walkDirs(
      args.ide,
      {
        source: "load submenu items - file",
        overrideDefaultIgnores: ignore()
          .add(defaultIgnoreFileAndDir)
          .add("!*.pdf"),
      },
      workspaceDirs,
    );
    const files = results.flat().slice(-MAX_SUBMENU_ITEMS);
    const withUniquePaths = getShortestUniqueRelativeUriPaths(
      files,
      workspaceDirs,
    );

    return withUniquePaths.map((file) => {
      return {
        id: file.uri,
        title: getUriPathBasename(file.uri),
        description: file.uniquePath,
      };
    });
  }
}

export default FileContextProvider;
