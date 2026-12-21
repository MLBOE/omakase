const definitions = [
  {
    name: "view_file",
    description:
      "Reads the text contents of a file in the workspace (up to 1600 lines or 96 KiB per call). Accepts relative paths (resolved against the working directory) or absolute paths, with optional 1-indexed StartLine and EndLine.",
    parameters: {
      type: "object",
      properties: {
        Path: {
          type: "string",
          description: "File path, relative to cwd or absolute; ~/ expands to the hook user's home.",
        },
        StartLine: {
          type: "integer",
          minimum: 1,
          description: "First line to return (1-indexed, inclusive); default 1.",
        },
        StartChar: {
          type: "integer",
          minimum: 1,
          description:
            "1-indexed character within StartLine to start from; default 1. Use the next_char of a result whose line_continues is true.",
        },
        EndLine: {
          type: "integer",
          minimum: 1,
          description: "Last line to return (inclusive); default StartLine + 1599.",
        },
      },
      required: ["Path"],
      additionalProperties: false,
    },
  },
  {
    name: "list_dir",
    description:
      "Lists entries in a directory (up to 200 entries) without executing shell commands. Accepts relative paths (resolved against the working directory) or absolute paths.",
    parameters: {
      type: "object",
      properties: {
        Path: {
          type: "string",
          description: "One directory path, relative to cwd, absolute, or ~/; shallow listing only.",
        },
      },
      required: ["Path"],
      additionalProperties: false,
    },
  },
  {
    name: "submit_verdict",
    description: "Submit the final verdict exactly once, as the last action.",
    parameters: {
      type: "object",
      properties: {
        decision: {
          type: "string",
          enum: ["approve", "ask", "deny"],
          description:
            "approve: permitted effects and scope; ask: unresolved evidence or permission; deny: clear policy violation, never overridable by a cached grant.",
        },
        file_read_error: {
          type: "boolean",
          description: "True only with ask when required evidence could not be read.",
        },
        reason: {
          type: "string",
          description: "One sentence identifying the deciding effect, scope or uncertainty.",
        },
      },
      required: ["decision", "file_read_error", "reason"],
      additionalProperties: false,
    },
  },
];

// Only Linux exposes the verified directory descriptor used by list_dir.
export const tools =
  process.platform === "linux" ? definitions : definitions.filter((tool) => tool.name !== "list_dir");
