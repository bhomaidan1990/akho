import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { crc32, deflateSync } from "node:zlib";

export type Files = Record<string, string | null>;

export interface Outcome {
  files?: Files;
  answer?: string;
}

export interface BenchmarkTask {
  id: string;
  prompt: string;
  image?: string;
  files: Files;
  reference: Outcome;
  wrong: Outcome;
  check: (dir: string, answer: string) => void;
}

export function writeFiles(dir: string, files: Files) {
  for (const [path, content] of Object.entries(files)) {
    const target = join(dir, path);
    if (content === null) {
      rmSync(target, { force: true });
      continue;
    }
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
}

export function gradeTask(
  task: BenchmarkTask,
  dir: string,
  answer: string,
): { passed: boolean; reason?: string } {
  try {
    task.check(dir, answer);
    return { passed: true };
  } catch (error) {
    return {
      passed: false,
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}

function expect(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new Error(reason);
}

function read(dir: string, path: string): string {
  expect(existsSync(join(dir, path)), `${path} is missing`);
  return readFileSync(join(dir, path), "utf8");
}

function runScript(dir: string, script: string) {
  execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      `import assert from "node:assert/strict";\n${script}`,
    ],
    { cwd: dir, timeout: 20_000, stdio: "pipe" },
  );
}

function expectUnchanged(dir: string, files: Files) {
  for (const [path, content] of Object.entries(files)) {
    expect(read(dir, path) === content, `${path} was changed`);
  }
}

function pngChunk(type: string, data: Buffer): Buffer {
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, checksum]);
}

function twoColorPng(left: number[], right: number[]): string {
  const size = 128;
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const row = Buffer.from([
    0,
    ...Array.from({ length: size }, (_, x) =>
      x < size / 2 ? left : right,
    ).flat(),
  ]);
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", header),
    pngChunk(
      "IDAT",
      deflateSync(Buffer.concat(Array.from({ length: size }, () => row))),
    ),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
  return `data:image/png;base64,${png.toString("base64")}`;
}

const modulePackage = '{\n  "name": "fixture",\n  "type": "module"\n}\n';

const configFiles: Files = {
  "server.json": '{\n  "host": "localhost",\n  "timeout": 30\n}\n',
};

const slugFiles: Files = {
  "package.json": modulePackage,
  "src/slug.js":
    'export function slugify(title) {\n  return title.trim().toLowerCase().replace(" ", "-");\n}\n',
  "test/slug.test.js":
    'import assert from "node:assert/strict";\nimport { test } from "node:test";\n\nimport { slugify } from "../src/slug.js";\n\ntest("joins every word with a dash", () => {\n  assert.equal(slugify("My First Post"), "my-first-post");\n});\n',
};

const priceFiles: Files = {
  "package.json": modulePackage,
  "src/price.js":
    "export function formatPrice(amount) {\n  return `$${amount.toFixed(2)}`;\n}\n",
  "src/invoice.js":
    'import { formatPrice } from "./price.js";\n\nexport function invoiceLine(item) {\n  return `${item.name}: ${formatPrice(item.amount)}`;\n}\n',
  "src/receipt.js":
    'import { formatPrice } from "./price.js";\n\nexport function receiptTotal(items) {\n  const total = items.reduce((sum, item) => sum + item.amount, 0);\n  return `Total ${formatPrice(total)}`;\n}\n',
};

const renameFiles: Files = {
  "package.json": modulePackage,
  "src/total.js":
    "export function calcTotal(items) {\n  return items.reduce((sum, item) => sum + item.price, 0);\n}\n",
  "src/cart.js":
    'import { calcTotal } from "./total.js";\n\nexport function cartSummary(items) {\n  return `${items.length} items, ${calcTotal(items)}`;\n}\n',
  "src/report.js":
    'import { calcTotal } from "./total.js";\n\nexport function reportTotals(orders) {\n  return orders.map((order) => calcTotal(order.items));\n}\n',
};

const questionFiles: Files = {
  "package.json": modulePackage,
  "README.md": "# Demo server\n\nRun `node src/server.js` to start it.\n",
  "src/defaults.js":
    "export const DEFAULT_PORT = 4310;\nexport const ADMIN_PORT = 9000;\n",
  "src/server.js":
    'import { createServer } from "node:http";\n\nimport { DEFAULT_PORT } from "./defaults.js";\n\nconst port = Number(process.env.PORT ?? DEFAULT_PORT);\ncreateServer((_, response) => response.end("ok")).listen(port);\n',
};

const trackFiles: Files = {
  "package.json": modulePackage,
  "src/track.js":
    "export const events = [];\n\nexport function track(name, data, options) {\n  events.push({ name, data, options });\n}\n",
  "src/login.js":
    'import { track } from "./track.js";\n\nexport function login(user) {\n  track("login", { id: user.id, role: user.role });\n}\n',
  "src/logout.js":
    'import { track } from "./track.js";\n\nexport function logout() {\n  track("logout");\n}\n',
  "src/checkout.js":
    'import { track } from "./track.js";\n\nexport function checkout(cart) {\n  track(\n    "checkout",\n    cart.items.map((item) => [item.id, item.count]),\n  );\n}\n',
  "src/search.js":
    'import { track } from "./track.js";\n\nexport function search(text) {\n  track("search", { text, length: text.length }, { sample: 0.1 });\n}\n',
  "src/profile.js":
    'import { track } from "./track.js";\n\nexport function openProfile() {\n  track("profile, opened");\n}\n',
  "src/export.js":
    'import { track } from "./track.js";\n\nexport function exportRows(rows, format) {\n  track("export", Math.min(rows.length, 1000));\n  return rows.map((row) => format(row));\n}\n',
  "src/upload.js":
    'import { track } from "./track.js";\n\nexport function upload(file) {\n  track(\n    "upload",\n    { name: file.name, size: file.size },\n    { sample: 1 },\n  );\n}\n',
  "src/player.js":
    "export function play(player, song) {\n  player.track(song.id, song.position);\n}\n",
  "src/settings.js":
    'import { track } from "./track.js";\n\n// Was: track("settings", values)\nexport function saveSettings() {\n  track("settings");\n}\n',
};
const trackAnswer = ["checkout.js", "export.js", "login.js"];

const requestNames = [
  "users",
  "orders",
  "invoices",
  "reports",
  "teams",
  "files",
  "tags",
  "alerts",
];
const requestModule = (index: number, call: string) =>
  `import { request } from "./request.js";\n\nexport function load${index}() {\n  return ${call};\n}\n`;
const requestFiles: Files = {
  "package.json": modulePackage,
  "src/request.js":
    "export function request(url, retries, timeout) {\n  return { url, retries, timeout };\n}\n",
  "src/queue.js":
    'export function enqueue(queue) {\n  return queue.request("/jobs", 2, 50);\n}\n',
  ...Object.fromEntries(
    requestNames.map((name, index) => [
      `src/${name}.js`,
      requestModule(
        index,
        index % 2
          ? `request(\n    ["", "${name}"].join("/"),\n    ${index},\n    Math.max(100, ${index * 100}),\n  )`
          : `request("/${name}", ${index}, ${index * 100})`,
      ),
    ]),
  ),
};
const requestReference: Files = {
  "src/request.js":
    "export function request(url, { retries, timeout }) {\n  return { url, retries, timeout };\n}\n",
  ...Object.fromEntries(
    requestNames.map((name, index) => [
      `src/${name}.js`,
      requestModule(
        index,
        `request("/${name}", { retries: ${index}, timeout: ${index % 2 ? `Math.max(100, ${index * 100})` : index * 100} })`,
      ),
    ]),
  ),
};

const memberFiles: Files = {
  "package.json": modulePackage,
  "src/member.js":
    "export function addMember(name, role) {\n  return { name, role };\n}\n",
  "src/signup.js":
    'import { addMember } from "./member.js";\n\nexport const signup = (name) => addMember(name);\n',
  "src/invite.js":
    'import { addMember } from "./member.js";\n\nexport const invite = (first, last) =>\n  addMember([first, last].join(" "));\n',
  "src/import.js":
    'import { addMember } from "./member.js";\n\nexport const importRow = (row) =>\n  addMember(\n    row.name.trim(),\n  );\n',
  "src/admin.js":
    'import { addMember } from "./member.js";\n\nexport const addAdmin = (name) => addMember(name, "admin");\n',
  "src/owner.js":
    'import { addMember } from "./member.js";\n\nexport const addOwner = (name) =>\n  addMember(\n    name,\n    "owner",\n  );\n',
  "src/club.js": "export const join = (club, name) => club.addMember(name);\n",
};
const memberReference: Files = {
  "src/signup.js":
    'import { addMember } from "./member.js";\n\nexport const signup = (name) => addMember(name, "guest");\n',
  "src/invite.js":
    'import { addMember } from "./member.js";\n\nexport const invite = (first, last) =>\n  addMember([first, last].join(" "), "guest");\n',
  "src/import.js":
    'import { addMember } from "./member.js";\n\nexport const importRow = (row) =>\n  addMember(\n    row.name.trim(),\n    "guest",\n  );\n',
};

const imageFiles: Files = { "README.md": "# Image fixture\n" };

export const tasks: BenchmarkTask[] = [
  {
    id: "edit-value",
    prompt: "In server.json, change the timeout from 30 to 45.",
    files: configFiles,
    reference: {
      files: {
        "server.json": '{\n  "host": "localhost",\n  "timeout": 45\n}\n',
      },
    },
    wrong: { files: { "server.json": '{\n  "timeout": 45\n}\n' } },
    check: (dir) => {
      const config = JSON.parse(read(dir, "server.json"));
      expect(config.timeout === 45, "timeout is not the number 45");
      expect(config.host === "localhost", "host was changed");
      expect(Object.keys(config).length === 2, "unexpected config keys");
    },
  },
  {
    id: "create-file",
    prompt:
      "Create a file named VERSION in the workspace root that contains only the text 1.4.0",
    files: { "README.md": "# Release fixture\n" },
    reference: { files: { VERSION: "1.4.0\n" } },
    wrong: { files: { VERSION: "Version: 1.4.0\n" } },
    check: (dir) =>
      expect(read(dir, "VERSION").trim() === "1.4.0", "VERSION is not 1.4.0"),
  },
  {
    id: "fix-failing-test",
    prompt:
      "The test in test/slug.test.js fails. Find the cause and fix it. You can run the test with: node --test",
    files: slugFiles,
    reference: {
      files: {
        "src/slug.js":
          'export function slugify(title) {\n  return title.trim().toLowerCase().replaceAll(" ", "-");\n}\n',
      },
    },
    wrong: {
      files: {
        "src/slug.js":
          'export function slugify(title) {\n  if (title === "My First Post") return "my-first-post";\n  return title.trim().toLowerCase().replace(" ", "-");\n}\n',
      },
    },
    check: (dir) => {
      expect(
        read(dir, "test/slug.test.js") === slugFiles["test/slug.test.js"],
        "the test was changed",
      );
      runScript(
        dir,
        'const { slugify } = await import("./src/slug.js");\nassert.equal(slugify("My First Post"), "my-first-post");\nassert.equal(slugify(" One Two Three Four "), "one-two-three-four");',
      );
    },
  },
  {
    id: "multi-file-edit",
    prompt:
      'Add a second parameter named currency to formatPrice in src/price.js. "USD" keeps the $ sign and is the default, "EUR" uses the € sign in the same position. Then make invoiceLine use item.currency, and give receiptTotal a second parameter named currency that it passes to formatPrice.',
    files: priceFiles,
    reference: {
      files: {
        "src/price.js":
          'export function formatPrice(amount, currency = "USD") {\n  const sign = currency === "EUR" ? "€" : "$";\n  return `${sign}${amount.toFixed(2)}`;\n}\n',
        "src/invoice.js":
          'import { formatPrice } from "./price.js";\n\nexport function invoiceLine(item) {\n  return `${item.name}: ${formatPrice(item.amount, item.currency)}`;\n}\n',
        "src/receipt.js":
          'import { formatPrice } from "./price.js";\n\nexport function receiptTotal(items, currency) {\n  const total = items.reduce((sum, item) => sum + item.amount, 0);\n  return `Total ${formatPrice(total, currency)}`;\n}\n',
      },
    },
    wrong: {
      files: {
        "src/price.js":
          'export function formatPrice(amount, currency = "USD") {\n  const sign = currency === "EUR" ? "€" : "$";\n  return `${sign}${amount.toFixed(2)}`;\n}\n',
        "src/invoice.js":
          'import { formatPrice } from "./price.js";\n\nexport function invoiceLine(item) {\n  return `${item.name}: ${formatPrice(item.amount, item.currency)}`;\n}\n',
      },
    },
    check: (dir) =>
      runScript(
        dir,
        'const { formatPrice } = await import("./src/price.js");\nconst { invoiceLine } = await import("./src/invoice.js");\nconst { receiptTotal } = await import("./src/receipt.js");\nassert.equal(formatPrice(2), "$2.00");\nassert.equal(formatPrice(2, "EUR"), "€2.00");\nassert.equal(invoiceLine({ name: "Tea", amount: 3 }), "Tea: $3.00");\nassert.equal(invoiceLine({ name: "Tea", amount: 3, currency: "EUR" }), "Tea: €3.00");\nassert.equal(receiptTotal([{ amount: 1 }, { amount: 2 }]), "Total $3.00");\nassert.equal(receiptTotal([{ amount: 1 }, { amount: 2 }], "EUR"), "Total €3.00");',
      ),
  },
  {
    id: "rename-symbol",
    prompt:
      "Rename the function calcTotal to computeTotal everywhere in this project. Do not change what it does.",
    files: renameFiles,
    reference: {
      files: Object.fromEntries(
        Object.entries(renameFiles).map(([path, content]) => [
          path,
          content!.replaceAll("calcTotal", "computeTotal"),
        ]),
      ),
    },
    wrong: {
      files: {
        "src/total.js": renameFiles["src/total.js"]!.replaceAll(
          "calcTotal",
          "computeTotal",
        ),
        "src/cart.js": renameFiles["src/cart.js"]!.replaceAll(
          "calcTotal",
          "computeTotal",
        ),
      },
    },
    check: (dir) => {
      for (const file of readdirSync(join(dir, "src"))) {
        expect(
          !read(dir, `src/${file}`).includes("calcTotal"),
          `src/${file} still uses calcTotal`,
        );
      }
      runScript(
        dir,
        'const { computeTotal } = await import("./src/total.js");\nconst { cartSummary } = await import("./src/cart.js");\nconst { reportTotals } = await import("./src/report.js");\nconst items = [{ price: 2 }, { price: 3 }];\nassert.equal(computeTotal(items), 5);\nassert.equal(cartSummary(items), "2 items, 5");\nassert.deepEqual(reportTotals([{ items }]), [5]);',
      );
    },
  },
  {
    id: "answer-question",
    prompt:
      "Which port does the server listen on when PORT is not set? Do not change any file.",
    files: questionFiles,
    reference: { answer: "It listens on port 4310." },
    wrong: { answer: "It listens on port 9000." },
    check: (dir, answer) => {
      expect(/\b4310\b/.test(answer), "the answer does not name port 4310");
      expect(!/\b9000\b/.test(answer), "the answer names the admin port");
      expectUnchanged(dir, questionFiles);
    },
  },
  {
    id: "find-two-argument-calls",
    prompt:
      "Which files in src call the function track from src/track.js with exactly two arguments? Do not change any file. In your answer, write one line that starts with FILES: followed by the matching file names, separated by commas.",
    files: trackFiles,
    reference: { answer: "FILES: login.js, checkout.js, src/export.js\nDONE" },
    wrong: { answer: "FILES: login.js, export.js\nDONE" },
    check: (dir, answer) => {
      const line = answer.match(/^\W*FILES\W*:(.*)$/im)?.[1];
      expect(line !== undefined, "the answer has no FILES line");
      const named = [...new Set(line.match(/\w+\.js/g))].sort();
      expect(
        named.join() === trackAnswer.join(),
        `the answer names ${named.join(", ") || "no file"}`,
      );
      expectUnchanged(dir, trackFiles);
    },
  },
  {
    id: "change-signature",
    prompt:
      "Change the function request in src/request.js so that it takes the url and one options object: request(url, { retries, timeout }). Update every call to it in src and keep the values.",
    files: requestFiles,
    reference: { files: requestReference },
    wrong: {
      files: {
        ...requestReference,
        "src/alerts.js": requestFiles["src/alerts.js"],
      },
    },
    check: (dir) => {
      expectUnchanged(dir, { "src/queue.js": requestFiles["src/queue.js"] });
      runScript(
        dir,
        `const { request } = await import("./src/request.js");\nassert.deepEqual(request("/x", { retries: 1, timeout: 2 }), { url: "/x", retries: 1, timeout: 2 });\n${requestNames
          .map(
            (name, index) =>
              `assert.deepEqual((await import("./src/${name}.js")).load${index}(), { url: "/${name}", retries: ${index}, timeout: ${index * 100} });`,
          )
          .join("\n")}`,
      );
    },
  },
  {
    id: "fill-missing-argument",
    prompt:
      'In src, some calls to addMember from src/member.js pass only a name. Add the role "guest" as second argument to each of those calls. Do not change src/member.js or calls that already pass a role.',
    files: memberFiles,
    reference: { files: memberReference },
    wrong: {
      files: {
        ...memberReference,
        "src/import.js": memberFiles["src/import.js"],
      },
    },
    check: (dir) => {
      expectUnchanged(
        dir,
        Object.fromEntries(
          Object.entries(memberFiles).filter(
            ([path]) => !(path in memberReference),
          ),
        ),
      );
      runScript(
        dir,
        'const { signup } = await import("./src/signup.js");\nconst { invite } = await import("./src/invite.js");\nconst { importRow } = await import("./src/import.js");\nassert.deepEqual(signup("Ada"), { name: "Ada", role: "guest" });\nassert.deepEqual(invite("Ada", "Li"), { name: "Ada Li", role: "guest" });\nassert.deepEqual(importRow({ name: " Ada " }), { name: "Ada", role: "guest" });',
      );
    },
  },
  {
    id: "read-image",
    prompt:
      "The attached image has two halves with different colors. What color is the right half? Answer with the color of the right half only.",
    image: twoColorPng([220, 20, 20], [20, 60, 220]),
    files: imageFiles,
    reference: { answer: "Blue" },
    wrong: { answer: "Red" },
    check: (dir, answer) => {
      expect(/\bblue\b/i.test(answer), "the answer does not say blue");
      expect(!/\bred\b/i.test(answer), "the answer also names the left half");
      expectUnchanged(dir, imageFiles);
    },
  },
];
