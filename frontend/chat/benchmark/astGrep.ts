import { matchesArgPattern } from "@continuedev/shared/tools/permissions/permissionModes";

export const AST_GREP_HINT =
  "\n\nThe command ast-grep is installed. It searches code by syntax, not text. Use run_terminal_command, for example: ast-grep run --lang js --pattern 'save($A, $B)' src";

export function isAstGrepSearch(command: string): boolean {
  const unquoted = command.replace(/'[^']*'/g, "x");
  return (
    matchesArgPattern("ast-grep", unquoted) &&
    /^ast-grep (?:run|-)/.test(unquoted) &&
    !/\s(?:-[a-zA-Z]*[Uir]|--(?:update-all|interactive|rewrite))/.test(unquoted)
  );
}
