import type { Skill, Tool } from "../..";
import { BUILT_IN_GROUP_NAME, BuiltInToolNames } from "../builtIn";

/**
 * Context budgets for the skill catalog, which is injected into the tool
 * description on every turn. Without a cap, adding skill packs (gstack,
 * ECC, ...) grows every request and can exhaust small local-model
 * contexts (e.g. 32k) before the user prompt. See issue #84.
 */
export const MAX_SKILL_CATALOG_CHARS = 4000;
export const MAX_SKILL_NAME_CHARS = 64;
export const MAX_SKILL_DESCRIPTION_CHARS = 200;
/** Cap for a single read_skill result (~3k tokens). */
export const MAX_SKILL_CONTENT_CHARS = 12000;
/** Cap for the available-names list in a SkillNotFound error. */
export const MAX_AVAILABLE_SKILL_NAMES_CHARS = 1000;

/** Slice without splitting a UTF-16 surrogate pair. */
function safeSlice(text: string, start: number, end?: number): string {
  let s = start;
  let e = end ?? text.length;
  const isLow = (code: number) => code >= 0xdc00 && code <= 0xdfff;
  const isHigh = (code: number) => code >= 0xd800 && code <= 0xdbff;
  if (s > 0 && s < text.length && isLow(text.charCodeAt(s))) {
    s += 1;
  }
  if (e > s && e < text.length && isHigh(text.charCodeAt(e - 1))) {
    e -= 1;
  }
  return text.slice(s, e);
}

/**
 * Skill name/description come from workspace files and are injected into
 * the tool description every turn, so they are untrusted input: collapse
 * all whitespace/newlines and strip control characters so a cloned repo
 * cannot smuggle multi-line instructions through a description, then cap
 * length. This does not make a description trustworthy -- it only keeps
 * it to one bounded line, like a catalog entry.
 */
export function sanitizeSkillCatalogField(
  value: string,
  maxChars: number,
): string {
  const oneLine = value
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (oneLine.length <= maxChars) {
    return oneLine;
  }
  return `${safeSlice(oneLine, 0, maxChars - 1)}…`;
}

export function capSkillName(name: string): string {
  return sanitizeSkillCatalogField(name, MAX_SKILL_NAME_CHARS);
}

export function capSkillDescription(description: string): string {
  return sanitizeSkillCatalogField(description, MAX_SKILL_DESCRIPTION_CHARS);
}

export function formatSkillCatalog(
  skills: Pick<Skill, "name" | "description">[],
): string {
  const entries = skills.map((skill) => ({
    name: capSkillName(skill.name),
    line: `\nname: ${capSkillName(skill.name)}\ndescription: ${capSkillDescription(skill.description)}\n`,
  }));
  const included: typeof entries = [];
  const omitted: typeof entries = [];
  let used = 0;
  for (const entry of entries) {
    if (used + entry.line.length > MAX_SKILL_CATALOG_CHARS) {
      omitted.push(entry);
    } else {
      included.push(entry);
      used += entry.line.length;
    }
  }
  if (omitted.length === 0) {
    return included.map((e) => e.line).join("");
  }
  // The omitted note (with names, so the user/model can name a skill
  // explicitly) must fit inside the same budget: drop included entries
  // from the end into the omitted list until it does.
  const note = () => {
    const names = omitted.map((e) => e.name).join(", ");
    const text = `\n(${omitted.length} more skill(s) omitted to stay within the context budget: ${names}. Ask the user to disable unused skills or name the skill explicitly.)\n`;
    return text.length <= MAX_SKILL_CATALOG_CHARS
      ? text
      : `${safeSlice(text, 0, MAX_SKILL_CATALOG_CHARS - 2)}…\n`;
  };
  while (
    included.length > 0 &&
    used + note().length > MAX_SKILL_CATALOG_CHARS
  ) {
    const dropped = included.pop()!;
    used -= dropped.line.length;
    omitted.unshift(dropped);
  }
  return included.map((e) => e.line).join("") + note();
}

/** Bounded "available skills" list for error messages. */
export function formatAvailableSkillNames(names: string[]): string {
  if (names.length === 0) {
    return "none";
  }
  const capped = names.map(capSkillName);
  let text = "";
  let shown = 0;
  for (const name of capped) {
    const next = shown === 0 ? name : `${text}, ${name}`;
    if (next.length > MAX_AVAILABLE_SKILL_NAMES_CHARS) {
      break;
    }
    text = next;
    shown += 1;
  }
  const rest = capped.length - shown;
  return rest > 0 ? `${text}, …and ${rest} more` : text;
}

/**
 * Cap a read_skill result while preserving both ends: skill safety
 * rules, verdict format, and approval gates conventionally live at the
 * tail, so a head-only cut amputates exactly those. The middle is
 * omitted with an explicit notice; total length stays within budget.
 */
export function truncateSkillContent(content: string): string {
  if (content.length <= MAX_SKILL_CONTENT_CHARS) {
    return content;
  }
  const notice = `\n\n[Skill content truncated: middle omitted to stay within the ${MAX_SKILL_CONTENT_CHARS}-character context budget; head and tail (safety/verdict/gate sections) preserved. Read supporting files on demand with resourcePath instead of loading everything at once.]\n\n`;
  const budget = MAX_SKILL_CONTENT_CHARS - notice.length;
  const headChars = Math.floor(budget * 0.65);
  const tailChars = budget - headChars;
  return (
    safeSlice(content, 0, headChars) +
    notice +
    safeSlice(content, content.length - tailChars)
  );
}

export function readSkillTool(): Tool {
  return {
    type: "function",
    displayTitle: "Read Skill",
    wouldLikeTo: "read skill {{{ skillName }}}",
    isCurrently: "reading skill {{{ skillName }}}",
    hasAlready: "read skill {{{ skillName }}}",
    readonly: true,
    isInstant: true,
    group: BUILT_IN_GROUP_NAME,
    function: {
      name: BuiltInToolNames.ReadSkill,
      description:
        "Read one enabled skill by its exact name. Call search_skills first to discover relevant skills. Only the selected skill is read; supporting files are loaded only when explicitly requested.",
      parameters: {
        type: "object",
        required: ["skillName"],
        properties: {
          skillName: {
            type: "string",
            description:
              "Exact name of one enabled skill returned by search_skills.",
          },
          resourcePath: {
            type: "string",
            description:
              "Optional skill-relative supporting file path (as listed when reading the skill without it). Read as text only; scripts are never executed.",
          },
        },
      },
    },
  };
}
