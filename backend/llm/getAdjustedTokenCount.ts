/**
 * Generic conservative token-count safety buffer for every model.
 * The model name never selects a multiplier.
 */
const TOKEN_SAFETY_MULTIPLIER = 1.26;

export function getAdjustedTokenCountFromModel(
  baseTokens: number,
  _modelName: string,
): number {
  return Math.ceil(baseTokens * TOKEN_SAFETY_MULTIPLIER);
}
