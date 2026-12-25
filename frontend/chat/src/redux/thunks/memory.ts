import { createAsyncThunk } from "@reduxjs/toolkit";
import { setMemorySuggestions } from "../slices/uiSlice";
import { ThunkApiType } from "../store";

export const loadMemorySuggestions = createAsyncThunk<
  void,
  undefined,
  ThunkApiType
>("memory/loadSuggestions", async (_, { dispatch, extra }) => {
  const result = await extra.ideMessenger.request(
    "memory/suggestions",
    undefined,
  );
  if (result.status === "error") throw new Error(result.error);
  dispatch(setMemorySuggestions(result.content));
});
