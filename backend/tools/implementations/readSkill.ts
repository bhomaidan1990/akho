import { ToolImpl } from ".";
import {
  loadMarkdownSkills,
  readSkillResource,
  resolveSkillResourceUri,
  skillResourceRelativePaths,
} from "../../config/markdown/loadMarkdownSkills";
import {
  ContinueError,
  ContinueErrorReason,
} from "@continuedev/shared/util/errors";
import { getOptionalStringArg, getStringArg } from "../parseArgs";
import {
  capSkillDescription,
  capSkillName,
  sanitizeSkillCatalogField,
  truncateSkillContent,
} from "@continuedev/shared/tools/definitions/readSkill";

const MAX_LISTED_RESOURCES = 50;

export const readSkillImpl: ToolImpl = async (args, extras) => {
  if (!args || typeof args.skillName !== "string" || !args.skillName.trim()) {
    throw new Error(
      'read_skill requires a non-empty skillName argument: pass the exact skillName value returned by search_skills, for example {"skillName": "my-skill"}. Do not call read_skill again with an empty skillName.',
    );
  }
  const skillName = getStringArg(args, "skillName");

  const { skills } = await loadMarkdownSkills(extras.ide, {
    includeContent: { skillName },
  });

  const skill = skills.find((s) => s.name === skillName);

  if (!skill?.directory) {
    throw new ContinueError(
      ContinueErrorReason.SkillNotFound,
      `Skill "${capSkillName(skillName)}" was not found or is no longer enabled. Search enabled skills again.`,
    );
  }

  const resourcePath = getOptionalStringArg(args, "resourcePath");
  const uri = {
    type: "file" as const,
    value: resolveSkillResourceUri(skill.directory, resourcePath ?? "SKILL.md"),
  };
  if (resourcePath) {
    // On-demand progressive disclosure through the safe resolver only:
    // traversal/absolute/symlink paths are rejected, content is read
    // (never executed, even for scripts/), and no permission is granted.
    const resourceContent = await readSkillResource(
      extras.ide,
      skill,
      resourcePath,
    );
    return [
      {
        name: `Skill: ${capSkillName(skill.name)} / ${sanitizeSkillCatalogField(resourcePath, 200)}`,
        description: capSkillDescription(skill.description),
        content: truncateSkillContent(resourceContent),
        uri,
      },
    ];
  }

  let content = skill.content;

  if (skill.allowedTools) {
    // Declarative Agent Skills metadata only: it grants no permissions and
    // every tool call remains subject to existing authorization.
    content += `\n\nDeclared allowed-tools (informational only, not a permission grant): ${sanitizeSkillCatalogField(skill.allowedTools, 500)}`;
  }

  const resources = skillResourceRelativePaths(skill);
  if (resources.length > 0) {
    content += `

## Supporting files
${resources
  .slice(0, MAX_LISTED_RESOURCES)
  .map((r) => sanitizeSkillCatalogField(r, 200))
  .join(
    "\n",
  )}${resources.length > MAX_LISTED_RESOURCES ? `\n…and ${resources.length - MAX_LISTED_RESOURCES} more` : ""}

Read one on demand by calling this tool again with skillName and resourcePath set to a path above. Scripts are read as text only and are never executed.`;
  }

  return [
    {
      name: `Skill: ${capSkillName(skill.name)}`,
      description: capSkillDescription(skill.description),
      content: truncateSkillContent(content),
      uri,
    },
  ];
};
