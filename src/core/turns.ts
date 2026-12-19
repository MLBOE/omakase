import { chars, shorten } from "./types.js";

/** Select from genuine turns in chronological order. Adapters establish provenance. */
export function selectTurns<T extends { text: string }>(turns: T[], limit: number) {
  const max = Math.min(12000, Math.floor(limit / 2));
  const entries = turns.map((turn) => ({ turn, text: shorten(turn.text, max) }));
  const first = entries[0];
  const kept = first ? [first] : [];
  let room = limit - (first ? chars(first.text) : 0);
  const latest: typeof kept = [];
  for (let i = entries.length - 1; i > 0; i--) {
    const size = chars(entries[i].text);
    if (size > room) break;
    latest.push(entries[i]);
    room -= size;
  }
  kept.push(...latest.reverse());
  const omitted = entries.length - kept.length;
  const texts = kept.map((entry) => entry.text);
  if (omitted) texts.splice(1, 0, `[${omitted} user turns omitted; restrictions unknown]`);
  return {
    texts,
    shown: kept.map(({ turn }, i) => ({ turn, position: i && omitted ? i + 1 : i })),
    partial: !!omitted || kept.some(({ turn, text }) => text !== turn.text),
  };
}
