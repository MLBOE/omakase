// CLI fixture for language-neutral GenAI and OpenAI contract tests; Pi calls reviewPi directly.
import { reviewPi } from "../dist/integrations/pi/review.js";

const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const {
  tool,
  input,
  cwd,
  turns,
  instructions: rules,
  privateDirs,
  omitted,
} = JSON.parse(Buffer.concat(chunks));
const result = await reviewPi(
  { tool, input, cwd },
  { turns, rules, privateDirs, startOmitted: omitted, gaps: false },
);
console.log(result.kind === "verdict" ? result.decision : "unavailable");
