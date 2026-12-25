import isPropValid from "@emotion/is-prop-valid";

export function shouldForwardProp(prop: string, target: unknown): boolean {
  return typeof target === "string" ? isPropValid(prop) : true;
}
