export function commandNames(command: string): string {
  const names = command
    .split("<<")[0]
    .replace(/\\\n/g, " ")
    .replace(/'[^']*'|"(?:\\.|[^"\\])*"/g, "_")
    .replace(/\d*>&\d+|&>/g, " ")
    .split(/[|&;\n()]+/)
    .map((segment) => {
      const words = segment.trim().split(/\s+/);
      const name = words.find((word) => !/^[A-Za-z_]\w*=/.test(word)) ?? "";
      return name.split("/").pop() ?? "";
    })
    .filter((name) => /^[A-Za-z.][\w.+-]*$/.test(name));
  return [...new Set(names)].join(", ") || command;
}
