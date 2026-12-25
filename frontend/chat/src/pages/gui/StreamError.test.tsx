import { screen } from "@testing-library/react";
import { expect, it } from "vitest";
import { renderWithProviders } from "../../util/test/render";
import StreamErrorDialog from "./StreamError";

it.each([
  "429 Too Many Requests",
  "401 Unauthorized",
  "403 Forbidden",
  "404 Not Found",
  "the server is overloaded",
  "something else",
])("offers to resubmit after %s", async (message) => {
  await renderWithProviders(<StreamErrorDialog error={new Error(message)} />);
  expect(await screen.findByText("Resubmit last message")).toBeInTheDocument();
});
