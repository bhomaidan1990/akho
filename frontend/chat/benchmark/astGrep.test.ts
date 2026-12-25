import { isAstGrepSearch } from "./astGrep";

it.each([
  ["ast-grep run --lang js --pattern 'save($A, $B)' src", true],
  ["ast-grep run -l js -p 'save($A); load()'", true],
  ["ast-grep -l js -p 'save($A)' src", true],
  ["ast-grep -p 'save($A)' -r 'load($A)' -U", false],
  ["ast-grep run -p 'save($A)' -r 'load($A)' -U", false],
  ["ast-grep run -p 'save($A)' --rewrite='load($A)'", false],
  ["ast-grep run -p 'save($A)' --update-all", false],
  ["ast-grep run -p 'save($A)' ; rm -rf src", false],
  ['ast-grep run -p "$(rm -rf src)"', false],
  ["ast-grep scan", false],
  ["node --test", false],
])("%s is a search: %s", (command, expected) => {
  expect(isAstGrepSearch(command)).toBe(expected);
});
