import fs from "fs";
import path from "path";

import workerpool from "workerpool";

export interface AsyncEncoder {
  encode(text: string): Promise<number[]>;
  decode(tokens: number[]): Promise<string>;
  close(): Promise<void>;
}

export class LlamaAsyncEncoder implements AsyncEncoder {
  private workerPool: workerpool.Pool;

  constructor() {
    this.workerPool = workerpool.pool(
      workerCodeFilePath("llamaTokenizerWorkerPool.mjs"),
    );
  }

  async encode(text: string): Promise<number[]> {
    return this.workerPool.exec("encode", [text]);
  }

  async decode(tokens: number[]): Promise<string> {
    return this.workerPool.exec("decode", [tokens]);
  }

  // TODO: this should be called somewhere before exit or potentially with a shutdown hook
  public async close(): Promise<void> {
    await this.workerPool.terminate();
  }
}

// this class does not yet do anything asynchronous
export class GPTAsyncEncoder implements AsyncEncoder {
  private workerPool: workerpool.Pool;

  constructor() {
    this.workerPool = workerpool.pool(
      workerCodeFilePath("tiktokenWorkerPool.mjs"),
    );
  }

  async encode(text: string): Promise<number[]> {
    return this.workerPool.exec("encode", [text]);
  }

  async decode(tokens: number[]): Promise<string> {
    return this.workerPool.exec("decode", [tokens]);
  }

  // TODO: this should be called somewhere before exit or potentially with a shutdown hook
  public async close(): Promise<void> {
    await this.workerPool.terminate();
  }
}

function workerCodeFilePath(workerFileName: string): string {
  if (process.env.NODE_ENV === "test") {
    // `cross-env` seems to make it so __dirname is the root of the project and not the directory containing this file
    return path.join(__dirname, "llm", workerFileName);
  }
  const candidate = path.join(__dirname, workerFileName);
  // Packaged Electron: workers are asarUnpack'ed, and worker_threads
  // cannot load from inside app.asar.
  if (
    candidate.includes("app.asar") &&
    !candidate.includes("app.asar.unpacked")
  ) {
    const unpacked = candidate.replace("app.asar", "app.asar.unpacked");
    try {
      if (fs.existsSync(unpacked)) {
        return unpacked;
      }
    } catch {
      // fall through to the asar path
    }
  }
  return candidate;
}
