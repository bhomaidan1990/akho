import { expect, it } from "vitest";
import { chatCsp } from "./util/chatCsp";

it("allows only the app's own scripts", () => {
  expect(chatCsp.split("; ")).toEqual([
    "script-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
  ]);
});
