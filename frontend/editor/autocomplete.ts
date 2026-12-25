export function completionEndColumn(
  completion: string,
  line: string,
  column: number,
) {
  const rest = line.slice(column - 1);
  const replacesRest = completion.includes("\n") || completion.endsWith(rest);
  return replacesRest ? line.length + 1 : column;
}
