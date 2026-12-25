import {
  modifyAnyConfigWithSharedConfig,
  SharedConfigSchema,
} from "@continuedev/shared/config/sharedConfig";
import { updateConfig } from "../slices/configSlice";
import { AppThunkDispatch, RootState, ThunkExtrasType } from "../store";

export function updateSharedConfig(change: SharedConfigSchema) {
  return (
    dispatch: AppThunkDispatch,
    getState: () => RootState,
    { ideMessenger }: ThunkExtrasType,
  ) => {
    const { config } = getState().config;
    dispatch(updateConfig(modifyAnyConfigWithSharedConfig(config, change)));
    ideMessenger.post("config/updateSharedConfig", change);
  };
}
