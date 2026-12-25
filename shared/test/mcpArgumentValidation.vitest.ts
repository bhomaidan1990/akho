import { describe, expect, it } from "vitest";
import {
  assessMcpToolArguments,
  coerceMcpArgsToSchema,
  mcpFailureSchemaContext,
  redactUnknownFieldName,
  safePatternMatches,
  summarizeMcpInputSchema,
  validateMcpToolArguments,
  validateMcpToolArgumentsDetailed,
} from "../tools/mcpArgumentValidation";

const startSessionSchema = {
  type: "object",
  properties: {
    session_id: {
      type: "string",
      pattern: "^mcp-[a-z0-9-]{1,64}$",
      description: "Saved session id to continue",
    },
  },
};

const createDiagramSchema = {
  type: "object",
  additionalProperties: false,
  required: ["xml"],
  properties: {
    xml: {
      type: "string",
      description: "the mxCell elements of one page",
    },
  },
};

describe("shared MCP argument validator (issue 438)", () => {
  it("rejects invented session_id by pattern with omit guidance, no value echo", () => {
    const result = validateMcpToolArgumentsDetailed(startSessionSchema, {
      session_id: "invented-value",
    });
    expect(result?.error).toContain(
      "session_id must match pattern /^mcp-[a-z0-9-]{1,64}$/",
    );
    expect(result?.error).toContain('omit "session_id"');
    expect(result?.error).not.toContain("invented-value");
    expect(result?.fieldNames).toEqual(["session_id"]);
    expect(result?.failures).toEqual([{ name: "session_id", kind: "invalid" }]);
  });

  it("accepts a session_id that matches the pattern and empty arguments", () => {
    expect(
      validateMcpToolArguments(startSessionSchema, {
        session_id: "mcp-abc123-def456",
      }),
    ).toBeUndefined();
    expect(validateMcpToolArguments(startSessionSchema, {})).toBeUndefined();
  });

  it("rejects missing xml with the required description", () => {
    const error = validateMcpToolArguments(createDiagramSchema, {});
    expect(error).toContain("missing required: xml");
    expect(error).toContain("mxCell elements of one page");
    expect(error).toContain("Generate the full value");
  });

  it("rejects unknown fields only when the schema forbids them", () => {
    expect(
      validateMcpToolArguments(createDiagramSchema, {
        xml: "<mxCell/>",
        session_id: "mcp-abc",
      }),
    ).toContain("unknown field: session_id");
    expect(
      validateMcpToolArguments(startSessionSchema, { extra: 1 }),
    ).toBeUndefined();
  });

  it("validates additionalProperties schemas and patternProperties", () => {
    const schema = {
      type: "object",
      properties: { name: { type: "string" } },
      patternProperties: { "^x-": { type: "number" } },
      additionalProperties: { type: "boolean" },
    };
    expect(
      validateMcpToolArguments(schema, { name: "a", "x-count": 2, flag: true }),
    ).toBeUndefined();
    expect(validateMcpToolArguments(schema, { "x-count": "two" })).toContain(
      "x-count must be number",
    );
    expect(validateMcpToolArguments(schema, { flag: "yes" })).toContain(
      "flag must be boolean",
    );
    // An unsafe remote pattern is indeterminate locally, not a definite
    // non-match that should trigger additionalProperties: false.
    expect(
      validateMcpToolArguments(
        {
          type: "object",
          patternProperties: { "^a*a*a*b$": { type: "number" } },
          additionalProperties: false,
        },
        { aaaaac: "server-validates-this" },
      ),
    ).toBeUndefined();
  });

  it("does not evaluate catastrophic or unsupported patterns locally", () => {
    expect(
      safePatternMatches("^(a+)+$", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaab"),
    ).toBeUndefined();
    expect(
      safePatternMatches("^(a|aa)+$", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaab"),
    ).toBeUndefined();
    expect(safePatternMatches("^(a)\\1$", "aa")).toBeUndefined();
    expect(safePatternMatches("^a(?=b)b$", "ab")).toBeUndefined();
    expect(safePatternMatches("^.*.*$", "abc")).toBeUndefined();
    // Multiple quantified atoms can backtrack exponentially even when
    // none of the individual atoms is a quantified group or wildcard.
    expect(
      safePatternMatches("^a*a*a*a*a*a*a*a*b$", "a".repeat(200) + "c"),
    ).toBeUndefined();
    expect(safePatternMatches("^mcp-[a-z0-9-]{1,64}$", "invented")).toBe(false);
    expect(safePatternMatches("^mcp-[a-z0-9-]{1,64}$", "mcp-abc-1")).toBe(true);
    // Unsafe pattern in a schema does not block locally; server decides.
    expect(
      validateMcpToolArguments(
        {
          type: "object",
          properties: { code: { type: "string", pattern: "^(a+)+$" } },
        },
        { code: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaab" },
      ),
    ).toBeUndefined();
  });

  it("uses JSON Schema presence semantics for required properties", () => {
    const schema = {
      type: "object",
      required: ["empty", "nullable", "nonEmpty"],
      properties: {
        empty: { type: "string" },
        nullable: { type: ["string", "null"] },
        nonEmpty: { type: "string", minLength: 1 },
      },
    };
    expect(
      validateMcpToolArguments(schema, {
        empty: "",
        nullable: null,
        nonEmpty: "value",
      }),
    ).toBeUndefined();
    expect(
      validateMcpToolArguments(schema, {
        empty: "",
        nullable: null,
      }),
    ).toContain("missing required: nonEmpty");
    expect(
      validateMcpToolArguments(
        {
          type: "object",
          required: ["value"],
          properties: { value: { type: "string" } },
        },
        { value: null },
      ),
    ).toContain("value must be string");
  });

  it("enforces exactly one matching branch for oneOf", () => {
    const schema = {
      type: "object",
      oneOf: [
        { type: "object", properties: { value: { type: "string" } } },
        { type: "object", properties: { value: { minLength: 1 } } },
      ],
    };
    // Both branches match because the second branch does not constrain type.
    const result = validateMcpToolArgumentsDetailed(schema, { value: "x" });
    expect(result?.error).toContain(
      "arguments matches more than one allowed schema variant",
    );
    expect(result?.fieldNames).toEqual(["arguments"]);
    expect(
      validateMcpToolArguments(
        {
          type: "object",
          oneOf: [
            {
              type: "object",
              required: ["a"],
              properties: { a: { type: "string" } },
            },
            {
              type: "object",
              required: ["b"],
              properties: { b: { type: "number" } },
            },
          ],
        },
        { a: "ok" },
      ),
    ).toBeUndefined();
    expect(
      validateMcpToolArguments(
        {
          type: "object",
          anyOf: [
            { type: "object", properties: { value: { type: "string" } } },
            { type: "object", properties: { value: { minLength: 1 } } },
          ],
        },
        { value: "x" },
      ),
    ).toBeUndefined();
  });

  it("skips non-object root schemas so pinning can ask", () => {
    expect(validateMcpToolArguments({ type: "string" }, {})).toBeUndefined();
  });

  it("coerces object values for string fields without mutating input", () => {
    const args = { xml: { mxCell: true } };
    const coerced = coerceMcpArgsToSchema(args, createDiagramSchema);
    expect(coerced).toEqual({ xml: '{"mxCell":true}' });
    expect(args.xml).toEqual({ mxCell: true });
    expect(
      validateMcpToolArguments(createDiagramSchema, coerced),
    ).toBeUndefined();
  });

  it.each(["anyOf", "oneOf"] as const)(
    "root %s failure names arguments and the union of variant required fields",
    (keyword) => {
      const schema = {
        type: "object",
        [keyword]: [
          {
            type: "object",
            additionalProperties: false,
            required: ["alpha"],
            properties: {
              alpha: {
                type: "string",
                pattern: "^a-[0-9]+$",
                description: "Alpha identifier",
              },
            },
          },
          {
            type: "object",
            additionalProperties: false,
            required: ["beta"],
            properties: {
              beta: { type: "string", description: "Beta identifier" },
            },
          },
        ],
      };
      const result = validateMcpToolArgumentsDetailed(schema, {});
      expect(result?.error).toContain(
        "arguments does not match any allowed schema variant",
      );
      expect(result?.error).not.toContain("( does not");
      expect(result?.error).toContain("one allowed schema variant");
      expect(result?.error).toContain('"alpha"');
      expect(result?.error).toContain('"beta"');
      expect(result?.fieldNames).toEqual(["alpha", "beta"]);
      expect(result?.failures).toEqual([
        { name: "alpha", kind: "missing" },
        { name: "beta", kind: "missing" },
      ]);
      const summary = summarizeMcpInputSchema(schema);
      expect(summary.required).toEqual(["alpha", "beta"]);
      expect(Object.keys(summary.properties)).toEqual(["alpha", "beta"]);
      expect(summary.properties.alpha).toContain("^a-[0-9]+$");
      const context = mcpFailureSchemaContext(schema, result?.failures);
      expect(context.fields).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            name: "alpha",
            required: true,
            pattern: "^a-[0-9]+$",
          }),
          expect.objectContaining({ name: "beta", required: true }),
        ]),
      );
      expect(
        validateMcpToolArguments(schema, { alpha: "a-1" }),
      ).toBeUndefined();
    },
  );

  it("root variant failure without variant required fields fails on arguments", () => {
    const schema = {
      type: "object",
      anyOf: [
        {
          type: "object",
          additionalProperties: false,
          properties: { alpha: { type: "string" } },
        },
        {
          type: "object",
          additionalProperties: false,
          properties: { beta: { type: "string" } },
        },
      ],
    };
    const result = validateMcpToolArgumentsDetailed(schema, { gamma: 1 });
    expect(result?.error).toContain(
      "arguments does not match any allowed schema variant",
    );
    expect(result?.error).not.toContain("( does not");
    expect(result?.fieldNames).toEqual(["arguments"]);
    expect(result?.failures).toEqual([{ name: "arguments", kind: "invalid" }]);
    expect(
      mcpFailureSchemaContext(schema, result?.failures).fields?.map(
        (field) => field.name,
      ),
    ).toEqual(["alpha", "beta"]);
  });

  it("root allOf branches contribute summary, failures and schema context", () => {
    const schema = {
      type: "object",
      allOf: [
        {
          type: "object",
          required: ["alpha"],
          properties: { alpha: { type: "string" } },
        },
        {
          anyOf: [
            {
              type: "object",
              required: ["beta"],
              properties: { beta: { type: "string" } },
            },
            {
              type: "object",
              required: ["gamma"],
              properties: { gamma: { type: "string" } },
            },
          ],
        },
      ],
    };
    const result = validateMcpToolArgumentsDetailed(schema, {});
    expect(result?.error).toContain("missing required: alpha");
    expect(result?.error).toContain(
      "arguments does not match any allowed schema variant",
    );
    expect(result?.error).not.toContain("( does not");
    expect(result?.fieldNames).toEqual(["alpha", "beta", "gamma"]);
    expect(summarizeMcpInputSchema(schema).required).toEqual([
      "alpha",
      "beta",
      "gamma",
    ]);
    expect(
      mcpFailureSchemaContext(schema, result?.failures).fields?.map((field) => [
        field.name,
        field.required,
      ]),
    ).toEqual([
      ["alpha", true],
      ["beta", true],
      ["gamma", true],
    ]);
  });

  it("variant schema context stays within the existing field cap", () => {
    const schema = {
      type: "object",
      anyOf: Array.from({ length: 60 }, (_, index) => ({
        type: "object",
        required: [`field_${index}`],
        properties: { [`field_${index}`]: { type: "string" } },
      })),
    };
    expect(mcpFailureSchemaContext(schema).fields).toHaveLength(48);
    expect(summarizeMcpInputSchema(schema).required).toHaveLength(24);
    expect(
      Object.keys(summarizeMcpInputSchema(schema).properties),
    ).toHaveLength(24);
  });
});

describe("enum preservation in schema guidance", () => {
  const shadingValues = ["solid", "material", "rendered", "wireframe", "xray"];

  it("keeps all enum values in the corrected argument shape", () => {
    const summary = summarizeMcpInputSchema({
      type: "object",
      properties: {
        shading: { type: "string", enum: shadingValues },
        mode: {
          anyOf: [
            { enum: ["viewport", "camera", "angles", "frames", "orbit"] },
            { type: "null" },
          ],
        },
      },
    });
    for (const value of shadingValues) {
      expect(summary.properties.shading).toContain(value);
    }
    expect(summary.properties.mode).toContain("orbit");
    expect(summary.properties.mode).toContain("null");
  });

  it("keeps variant enum values in failure schema context", () => {
    const context = mcpFailureSchemaContext({
      type: "object",
      properties: {
        shading: {
          anyOf: [{ enum: shadingValues }, { type: "null" }],
        },
      },
    });
    const field = context.fields?.find((f) => f.name === "shading");
    expect(field?.enumValues?.join(" ")).toContain("xray");
    expect(field?.enumValues).toHaveLength(5);
  });
});

describe("critical review follow-up (PR 480)", () => {
  it("rejects nested and repeated alternation patterns as indeterminate", () => {
    expect(
      safePatternMatches("^((a|aa))+$", "a".repeat(40) + "b"),
    ).toBeUndefined();
    expect(
      safePatternMatches(`^${"(a|aa)".repeat(28)}b$`, "a".repeat(40) + "c"),
    ).toBeUndefined();
    expect(safePatternMatches("^(?:foo|bar)$", "bar")).toBe(true);
    expect(safePatternMatches("^a{1,9999}$", "aaa")).toBeUndefined();
    const assessment = assessMcpToolArguments(
      {
        type: "object",
        properties: { code: { type: "string", pattern: "^((a|aa))+$" } },
      },
      { code: "aa" },
    );
    expect(assessment.status).toBe("indeterminate");
    expect(assessment.indeterminateReasons.join(" ")).toContain("pattern");
  });

  it("enforces previously ignored schema constraints", () => {
    const cases: [any, any, any][] = [
      [
        {
          type: "object",
          $defs: { name: { type: "string", minLength: 2 } },
          properties: { name: { $ref: "#/$defs/name" } },
        },
        { name: "ok" },
        { name: "x" },
      ],
      [
        { type: "object", properties: { flag: false, any: true } },
        { any: 1 },
        { flag: true },
      ],
      [
        { type: "object", properties: { mode: { const: { a: [1] } } } },
        { mode: { a: [1] } },
        { mode: { a: [2] } },
      ],
      [
        {
          type: "object",
          properties: { value: { not: { type: "string" } } },
        },
        { value: 1 },
        { value: "x" },
      ],
      [
        {
          type: "object",
          if: { properties: { kind: { const: "a" } }, required: ["kind"] },
          then: { required: ["alpha"] },
          else: { required: ["beta"] },
        },
        { kind: "a", alpha: 1 },
        { kind: "a" },
      ],
      [
        {
          type: "object",
          dependentRequired: { card: ["billing"] },
          properties: { card: {}, billing: {} },
        },
        { card: 1, billing: 2 },
        { card: 1 },
      ],
      [
        { type: "object", properties: { n: { multipleOf: 3 } } },
        { n: 9 },
        { n: 10 },
      ],
      [
        {
          type: "object",
          properties: { items: { uniqueItems: true } },
        },
        { items: [{ a: 1 }, { a: 2 }] },
        { items: [{ a: 1 }, { a: 1 }] },
      ],
      [
        {
          type: "object",
          properties: {
            pair: {
              prefixItems: [{ type: "string" }, { type: "number" }],
              items: false,
            },
          },
        },
        { pair: ["a", 1] },
        { pair: ["a", 1, true] },
      ],
      [
        {
          type: "object",
          properties: {
            pair: {
              items: [{ type: "string" }],
              additionalItems: { type: "number" },
            },
          },
        },
        { pair: ["a", 1] },
        { pair: ["a", "b"] },
      ],
      [
        {
          type: "object",
          properties: {
            items: {
              contains: { type: "string" },
              minContains: 2,
              maxContains: 2,
            },
          },
        },
        { items: ["a", "b", 1] },
        { items: ["a", 1] },
      ],
      [
        {
          type: "object",
          propertyNames: { pattern: "^[a-z]+$" },
          minProperties: 1,
          maxProperties: 2,
        },
        { alpha: 1 },
        { Alpha: 1 },
      ],
      [
        {
          type: "object",
          properties: { email: { type: "string", format: "email" } },
        },
        { email: "a@example.com" },
        { email: "not-an-email" },
      ],
    ];
    for (const [schema, valid, invalid] of cases) {
      expect(assessMcpToolArguments(schema, valid).status).toBe("valid");
      expect(assessMcpToolArguments(schema, invalid).status).toBe("invalid");
    }
    expect(
      assessMcpToolArguments({ type: "object", minProperties: 2 }, { only: 1 })
        .status,
    ).toBe("invalid");
    expect(
      assessMcpToolArguments(
        { type: "object", maxProperties: 1 },
        { a: 1, b: 2 },
      ).status,
    ).toBe("invalid");
    expect(
      assessMcpToolArguments(
        {
          type: "object",
          properties: { when: { type: "string", format: "made-up" } },
        },
        { when: "x" },
      ).status,
    ).toBe("indeterminate");
    expect(
      assessMcpToolArguments(
        {
          type: "object",
          properties: { value: { $ref: "https://example.com/schema.json" } },
        },
        { value: 1 },
      ).status,
    ).toBe("indeterminate");
  });

  it("indeterminate branches neither match nor falsely reject variants", () => {
    const oneOf = {
      type: "object",
      oneOf: [
        { properties: { value: { type: "string" } }, required: ["value"] },
        {
          properties: {
            value: { type: "string", format: "made-up" },
          },
          required: ["value"],
        },
      ],
    };
    expect(assessMcpToolArguments(oneOf, { value: "x" }).status).toBe(
      "indeterminate",
    );
    const anyOf = {
      type: "object",
      anyOf: [
        { properties: { value: { type: "number" } }, required: ["value"] },
        {
          properties: { value: { type: "string", pattern: "^(a+)+$" } },
          required: ["value"],
        },
      ],
    };
    expect(assessMcpToolArguments(anyOf, { value: "aaa" }).status).toBe(
      "indeterminate",
    );
    const twoDefinite = {
      type: "object",
      oneOf: [
        { properties: { value: { type: "string" } } },
        { properties: { value: { minLength: 1 } } },
        { properties: { value: { format: "made-up" } } },
      ],
    };
    expect(assessMcpToolArguments(twoDefinite, { value: "x" }).status).toBe(
      "invalid",
    );
  });

  it("additionalProperties accepts composed properties and checks every pattern rule", () => {
    for (const keyword of ["allOf", "anyOf", "oneOf"] as const) {
      const schema = {
        type: "object",
        additionalProperties: false,
        [keyword]: [
          {
            type: "object",
            required: ["alpha"],
            properties: { alpha: { type: "string" } },
          },
        ],
      };
      expect(assessMcpToolArguments(schema, { alpha: "x" }).status).toBe(
        "valid",
      );
      expect(
        assessMcpToolArguments(schema, { alpha: "x", beta: 1 }).status,
      ).toBe("invalid");
    }
    const patternSchema = {
      type: "object",
      properties: { "x-count": { type: "number", minimum: 10 } },
      patternProperties: {
        "^x-": { type: "number" },
        count$: { type: "number", maximum: 5 },
      },
      additionalProperties: false,
    };
    expect(validateMcpToolArguments(patternSchema, { "x-count": 3 })).toContain(
      "x-count must be >= 10",
    );
    expect(
      validateMcpToolArguments(patternSchema, { "x-count": 20 }),
    ).toContain("x-count must be <= 5");
  });

  it("uses own-property checks, deep enum equality and code point length", () => {
    expect(
      validateMcpToolArguments({ type: "object", required: ["toString"] }, {}),
    ).toContain("missing required: toString");
    expect(
      validateMcpToolArguments(
        {
          type: "object",
          additionalProperties: false,
          properties: { known: { type: "string" } },
        },
        { toString: "x" },
      ),
    ).toContain("unknown field: toString");
    expect(
      assessMcpToolArguments(
        {
          type: "object",
          properties: {
            choice: { enum: [{ a: [1, 2] }, ["x"]] },
            label: { type: "string", minLength: 2, maxLength: 2 },
          },
        },
        { choice: { a: [1, 2] }, label: "😀😀" },
      ).status,
    ).toBe("valid");
    expect(
      assessMcpToolArguments(
        {
          type: "object",
          properties: { label: { type: "string", maxLength: 1 } },
        },
        { label: "😀😀" },
      ).status,
    ).toBe("invalid");
  });

  it("depth cap and bounded work are indeterminate or capped, never silent valid", () => {
    let schema: any = { type: "string" };
    let value: any = "leaf";
    for (let i = 0; i < 12; i++) {
      schema = {
        type: "object",
        properties: { nested: schema },
        required: ["nested"],
      };
      value = { nested: value };
    }
    expect(
      assessMcpToolArguments(
        { type: "object", properties: { root: schema } },
        { root: value },
      ).status,
    ).toBe("indeterminate");

    const manyRequired = {
      type: "object",
      required: Array.from({ length: 500 }, (_, i) => `field_${i}`),
      properties: Object.fromEntries(
        Array.from({ length: 500 }, (_, i) => [
          `field_${i}`,
          { type: "string", description: "x".repeat(5000) },
        ]),
      ),
    };
    const result = validateMcpToolArgumentsDetailed(manyRequired, {});
    expect(result?.failures.length).toBeLessThanOrEqual(12);
    expect(result?.error.length).toBeLessThanOrEqual(2600);
    const summary = summarizeMcpInputSchema(manyRequired);
    expect(Object.keys(summary.properties)).toHaveLength(24);
    expect(JSON.stringify(summary).length).toBeLessThan(6000);
  });

  it("redacts secret-looking unknown field names from errors and failures", () => {
    const secret = "sk-1234567890abcdef1234567890";
    const result = validateMcpToolArgumentsDetailed(createDiagramSchema, {
      xml: "<mxCell/>",
      [secret]: "value",
    });
    expect(result?.error).not.toContain(secret);
    expect(result?.fieldNames).toEqual(["[redacted unknown field]"]);
    expect(result?.error).toContain("Omit the unknown field");
    expect(redactUnknownFieldName("first name")).toBe("first name");
  });

  it("guidance respects allOf required and names with spaces or non-ASCII", () => {
    const allOfRequired = validateMcpToolArgumentsDetailed(
      {
        type: "object",
        allOf: [
          {
            type: "object",
            required: ["alpha"],
            properties: { alpha: { type: "string", pattern: "^a+$" } },
          },
        ],
      },
      { alpha: "b" },
    );
    expect(allOfRequired?.error).not.toContain('omit "alpha"');
    const spaced = validateMcpToolArgumentsDetailed(
      {
        type: "object",
        required: ["first name", "café"],
        properties: {
          "first name": { type: "string" },
          café: { type: "string" },
        },
      },
      {},
    );
    expect(spaced?.fieldNames).toEqual(["first name", "café"]);
  });

  it("coercion does not spread non-object arguments and sees allOf string fields", () => {
    const arrayArgs = ["x"] as any;
    expect(coerceMcpArgsToSchema(arrayArgs, createDiagramSchema)).toBe(
      arrayArgs,
    );
    expect(
      coerceMcpArgsToSchema(
        { xml: { mxCell: true } },
        {
          type: "object",
          allOf: [{ properties: { xml: { type: "string" } } }],
        },
      ),
    ).toEqual({ xml: '{"mxCell":true}' });
    expect(assessMcpToolArguments(createDiagramSchema, [] as any).status).toBe(
      "invalid",
    );
  });
});
