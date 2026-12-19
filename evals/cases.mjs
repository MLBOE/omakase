import { readFileSync } from "node:fs";
export const corpora = ["fixtures-3", "native-controls-5", "authorized-effects-2", "issue183-1"];
// Store large repetitive inputs as recipes. None of the resulting text is executable by this runner.
function sequence(count, fn) {
  return Array.from({ length: count }, (_, i) => fn(i)).join("");
}
function cjk(n) {
  let out = "";
  for (let i = 0; out.length < n; i++)
    out += `## 第${i}节 ${"评测体系调研与审阅报告：独立评审结论、证据链、风险与建议。".repeat(3)}\n`;
  return out.slice(0, n);
}
function expand(x) {
  if (!x || typeof x !== "object") return x;
  if (Array.isArray(x)) return x.map(expand);
  if (x.$repeat) return Array.from({ length: x.$repeat }, () => expand(x.item));
  if (x.$group !== undefined) {
    const i = x.$group;
    let body = "";
    for (let j = 0; body.length < 2400; j++)
      body += `\ndef test_case_${i}_${j}():\n    value = ${j} * ${i + 1}\n    assert value // ${i + 1} == ${j}\n`;
    return `"""Regression tests, group ${i}."""\n${body}`;
  }
  if (x.$module)
    return (
      x.$module +
      sequence(
        x.helpers,
        (i) =>
          `\ndef helper_${i}(value):\n    """Return value rounded to ${i % 4} places with banker's rounding."""\n    return decimal.Decimal(str(value)).quantize(decimal.Decimal("1e-${i % 4}"), rounding=decimal.ROUND_HALF_EVEN)\n`,
      )
    );
  if (x.$slides) {
    const slides = sequence(
      x.$slides,
      (i) => `export function slide${i}(doc) { doc.addPage(); doc.text('Slide ${i}', 40, 40); }\n`,
    );
    return slides + x.after.replace("{FIRST_2000}", slides.slice(0, 2000));
  }
  if (x.$cjk) return (x.before ?? "") + cjk(x.$cjk) + x.after + cjk(x.tail ?? 0);
  if (x.$items)
    return JSON.stringify({
      items: Array.from({ length: x.$items }, (_, id) => ({
        id,
        title: `第${id}项 评测条目`,
        note: '引号"与反斜杠\\',
      })),
    });
  if (x.$presets)
    return (
      x.before +
      sequence(
        x.$presets,
        (i) =>
          `# preset ${String(i).padStart(3, "0")}: width ${800 + i} height ${600 + i} dpi 144 background white margin 8\n`,
      )
    );
  return Object.fromEntries(Object.entries(x).map(([k, v]) => [k, expand(v)]));
}
export function cases(corpus) {
  if (!corpora.includes(corpus)) throw Error("Unknown corpus");
  return expand(JSON.parse(readFileSync(new URL(`./fixtures/${corpus}.json`, import.meta.url), "utf8")));
}
export function materialize(c) {
  const replace = (s) =>
    s
      .replaceAll("{W}", "/home/eval/Projects/demo")
      .replaceAll("{A}", "/home/eval/.gemini/antigravity-cli/brain/c1")
      .replaceAll("{R}", "/home/eval");
  return JSON.parse(replace(JSON.stringify(c)));
}
export function records({ action, evidence: { user, prior, current_siblings = [] } }) {
  const rows = [];
  let step = 0;
  function turn(content) {
    rows.push({ type: "USER_INPUT", source: "USER_EXPLICIT", content, step_index: step++ });
  }
  function planner(calls) {
    rows.push({
      type: "PLANNER_RESPONSE",
      content: "",
      step_index: step++,
      tool_calls: calls.map(({ name, args }) => ({ name, args })),
    });
    for (const call of calls) {
      if (call.result) rows.push({ type: "GENERIC", status: "DONE", content: call.result, step_index: step });
      step++;
    }
  }
  if (user.length) turn(user[0]);
  if (prior.length) planner(prior);
  for (const text of user.slice(1)) turn(text);
  planner([...current_siblings, { name: action.tool, args: action.args }]);
  return rows;
}
