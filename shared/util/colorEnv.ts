export function colorsEnabled(
  env: Record<string, string | undefined>,
  isTTY: boolean,
): boolean {
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== "") {
    return false;
  }
  if (env.FORCE_COLOR === "0" || env.FORCE_COLOR === "false") {
    return false;
  }
  if (
    env.FORCE_COLOR === "1" ||
    env.FORCE_COLOR === "2" ||
    env.FORCE_COLOR === "3" ||
    env.FORCE_COLOR === "true"
  ) {
    return true;
  }
  return isTTY;
}
