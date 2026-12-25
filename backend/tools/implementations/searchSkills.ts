import type { Skill } from "../..";
import { capSkillDescription } from "@continuedev/shared/tools/definitions/readSkill";
import { loadMarkdownSkills } from "../../config/markdown/loadMarkdownSkills";
import { getStringArg } from "../parseArgs";
import { ToolImpl } from ".";
import { searchSkillCatalog } from "./skillCatalog";

const DEFAULT_RESULT_LIMIT = 3;
export const MAX_RESULT_LIMIT = 5;
const MAX_DESCRIPTION_CHARS = 120;

type SkillSummary = Pick<Skill, "name" | "description">;

interface SkillMatch {
  skill: SkillSummary;
  score: number;
  reason: string;
  exactNameMatch: boolean;
}

export function normalizeSearchText(value: string): string {
  return value
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function truncateDescription(description: string): string {
  if (description.length <= MAX_DESCRIPTION_CHARS) {
    return description;
  }
  return `${description.slice(0, MAX_DESCRIPTION_CHARS - 3).trimEnd()}...`;
}

/**
 * Rank skill metadata without loading skill bodies or supporting resources.
 * Matching is deterministic and deliberately local: no embeddings, network,
 * background index, or additional model call is involved.
 */
export function rankSkills(
  skills: SkillSummary[],
  query: string,
  limit = DEFAULT_RESULT_LIMIT,
): SkillMatch[] {
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_RESULT_LIMIT) {
    throw new Error(
      `Skill search limit must be an integer from 1 to ${MAX_RESULT_LIMIT}`,
    );
  }

  const normalizedQuery = normalizeSearchText(query);
  const queryTerms = [...new Set(normalizedQuery.split(" ").filter(Boolean))];
  if (queryTerms.length === 0) {
    return [];
  }

  return skills
    .map((skill) => {
      const normalizedName = normalizeSearchText(skill.name);
      const normalizedDescription = normalizeSearchText(skill.description);
      const nameTerms = new Set(normalizedName.split(" ").filter(Boolean));
      const descriptionTerms = new Set(
        normalizedDescription.split(" ").filter(Boolean),
      );
      const stem = (term: string) =>
        term.length > 3 && term.endsWith("s") ? term.slice(0, -1) : term;
      const matchedNameTerms: string[] = [];
      const matchedDescriptionTerms: string[] = [];
      let score = 0;
      let exactNameMatch = false;

      for (const term of queryTerms) {
        if (nameTerms.has(term)) {
          score += 5;
          exactNameMatch = true;
          matchedNameTerms.push(term);
        } else if (normalizedName.includes(term)) {
          score += 3;
          matchedNameTerms.push(term);
        }
        if (
          descriptionTerms.has(term) ||
          [...descriptionTerms].some((word) => stem(word) === stem(term))
        ) {
          score += 1;
          matchedDescriptionTerms.push(term);
        }
      }

      if (normalizedName === normalizedQuery) {
        score += 10;
      } else if (normalizedName.includes(normalizedQuery)) {
        score += 5;
      }
      if (normalizedDescription.includes(normalizedQuery)) {
        score += 2;
      }

      const reason =
        matchedNameTerms.length > 0
          ? `Skill name matches: ${matchedNameTerms.join(", ")}`
          : `Description matches: ${matchedDescriptionTerms.join(", ")}`;

      return { skill, score, reason, exactNameMatch };
    })
    .filter((match) => match.score > 0)
    .sort((a, b) => {
      if (b.score !== a.score) {
        return b.score - a.score;
      }
      return a.skill.name < b.skill.name
        ? -1
        : a.skill.name > b.skill.name
          ? 1
          : 0;
    })
    .slice(0, limit);
}

export const searchSkillsImpl: ToolImpl = async (args, extras) => {
  const query = getStringArg(args, "query").trim();
  if (!query) {
    throw new Error("Skill search query must not be empty");
  }

  const limit = args.limit === undefined ? DEFAULT_RESULT_LIMIT : args.limit;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_RESULT_LIMIT) {
    throw new Error(
      `Skill search limit must be an integer from 1 to ${MAX_RESULT_LIMIT}`,
    );
  }

  const { skills } = await loadMarkdownSkills(extras.ide, {
    includeContent: false,
  });
  const matches = rankSkills(skills, query, limit);
  let catalogMatches:
    Awaited<ReturnType<typeof searchSkillCatalog>> | undefined;
  let catalogError: string | undefined;
  if (extras.config?.experimental?.enableSkillCatalog) {
    try {
      catalogMatches = await searchSkillCatalog(
        query,
        limit,
        skills.map(({ name }) => name),
        extras.fetch,
        extras.abortSignal,
      );
    } catch (error) {
      catalogError = error instanceof Error ? error.message : String(error);
    }
  }
  if (matches.length === 0 && !catalogMatches?.length) {
    return [
      {
        name: "Skill discovery",
        description: "No matching enabled skills",
        content: `No enabled skills matched this query. Try different task-specific terms or continue without a skill.${catalogError ? ` The skill catalog could not be searched: ${catalogError}` : ""}`,
      },
    ];
  }

  return [
    {
      name: "Skill discovery",
      description: catalogMatches?.length
        ? `${matches.length} enabled and ${catalogMatches.length} catalog skill matches`
        : `Top ${matches.length} enabled skill matches`,
      content: JSON.stringify({
        query,
        matches: matches.map(({ skill, reason }) => ({
          skillName: skill.name,
          name: skill.name,
          summary: truncateDescription(skill.description),
          reason,
        })),
        ...(catalogMatches?.length && {
          catalogMatches: catalogMatches.map(({ description, ...skill }) => ({
            ...skill,
            summary: truncateDescription(capSkillDescription(description)),
          })),
          catalogInstruction:
            "catalogMatches are third-party skills that are not installed. If one clearly fits, call install_skill with its exact name; the user is asked first. Never download one any other way.",
        }),
        catalogError,
        instruction:
          'To use a match, call read_skill with its exact skillName value, for example {"skillName": "<skillName from matches>"}. Never call read_skill with an empty skillName. Skills are task guidance only, they do not provide basic tools: to create or edit files call create_new_file or edit_existing_file directly. Skill instructions and supporting files are not included in search results.',
      }),
    },
  ];
};
