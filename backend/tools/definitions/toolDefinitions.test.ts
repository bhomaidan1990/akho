import { describe, expect, it } from "@jest/globals";
import { ConfigDependentToolParams, GetTool, Tool } from "../..";
import * as toolDefinitions from "./index";

describe("Tool Definitions", () => {
  // Mock params for tools that need them
  const mockParams: ConfigDependentToolParams = {
    rules: [],
    enableExperimentalTools: false,
    isRemote: false,
    modelName: "a model",
    ide: {} as any,
  };

  // Helper function to get the actual tool object
  const getToolObject = async (
    toolDefinition: Tool | GetTool,
  ): Promise<Tool> => {
    if (typeof toolDefinition === "function") {
      return toolDefinition(mockParams);
    }
    return toolDefinition;
  };

  it("keeps skill tool definitions independent of the installed skill catalog", async () => {
    const readSkill = await getToolObject(toolDefinitions.readSkillTool);
    const searchSkills = await getToolObject(toolDefinitions.searchSkillsTool);

    expect(readSkill.function.description).toContain("search_skills");
    expect(readSkill.function.description).not.toContain(
      "available skills listed below",
    );
    expect(searchSkills.function.description).toContain("at most 3");
    expect(searchSkills.function.description).not.toContain("SKILL.md");
  });

  it("registers Agent tools replacing the removed providers", async () => {
    const names = new Set<string>();
    for (const toolDefinition of Object.values(toolDefinitions)) {
      names.add((await getToolObject(toolDefinition)).function.name);
    }
    for (const name of [
      "ls",
      "grep_search",
      "view_diff",
      "search_web",
      "read_file",
      "codebase",
      "fetch_url_content",
      "read_currently_open_file",
      "view_repo_map",
      "view_subdirectory",
    ]) {
      expect(names.has(name)).toBe(true);
    }
  });

  it("should have all required parameters defined in properties for each tool", async () => {
    const exportedTools = Object.values(toolDefinitions);

    for (const toolDefinition of exportedTools) {
      const tool = await getToolObject(toolDefinition);

      // Each tool should have the required structure
      expect(tool).toHaveProperty("type", "function");
      expect(tool).toHaveProperty("function");
      expect(tool.function).toHaveProperty("parameters");

      const parameters = tool.function.parameters;

      // If there are required parameters, they should be defined in properties
      if (
        parameters &&
        parameters.required &&
        Array.isArray(parameters.required)
      ) {
        expect(parameters).toHaveProperty("properties");
        expect(typeof parameters.properties).toBe("object");

        // Check each required parameter is defined in properties
        parameters.required.forEach((requiredParam: string) => {
          expect(parameters.properties).toHaveProperty(requiredParam);

          // Each property should have at least a type
          const property = parameters.properties[requiredParam];
          expect(property).toHaveProperty("type");
          expect(typeof property.type).toBe("string");
        });
      }
    }
  });
});
