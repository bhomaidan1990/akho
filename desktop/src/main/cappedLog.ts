import { closeSync, fstatSync, openSync, renameSync, writeSync } from "node:fs";

export function openCappedLog(path: string, maxBytes: number) {
  let fd = openSync(path, "a", 0o600);
  let size = fstatSync(fd).size;
  return (chunk: string | Uint8Array) => {
    const data = Buffer.from(chunk as string);
    if (size > 0 && size + data.length > maxBytes) {
      closeSync(fd);
      renameSync(path, `${path}.1`);
      fd = openSync(path, "a", 0o600);
      size = 0;
    }
    size += writeSync(fd, data);
  };
}
