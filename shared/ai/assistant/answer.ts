/**
 * A conversation as a small model reads it, and its answer read back: shared by every model the assistant thinks with on
 * the person's own device, in the browser and in Framely Bridge. It depends on nothing, so that Bridge can carry it.
 */

/** One turn: what the person said, what the assistant said and asked for, or what a tool answered. */
export type TalkTurn =
  | { role: 'user'; text: string }
  | { role: 'assistant'; text: string; calls: Array<{ id: string; name: string; arguments: string }> }
  | { role: 'tool'; id: string; text: string };

export const cut = (text: string, most: number): string => (text.length > most ? `${text.slice(0, most - 1)}…` : text);

/** The most of one turn that is read: what was asked, what it said itself, what a tool found. */
const LINE_MOST = { asked: 1_200, said: 600, found: 1_400 };

/** The conversation as lines, newest kept: each tool's answer under the name of the call it answers. */
export function conversationLines(dialogue: readonly TalkTurn[], room: number, called?: ReadonlyMap<string, string>, most = LINE_MOST): string {
  const names = new Map<string, string>(called);
  const lines: string[] = [];
  for (const turn of dialogue) {
    if (turn.role === 'user') lines.push(`Person: ${cut(turn.text, most.asked)}`);
    else if (turn.role === 'assistant') {
      for (const call of turn.calls) names.set(call.id, call.name);
      const calls = turn.calls.map((call) => `${call.name} ${cut(call.arguments, 400)}`);
      lines.push(`You: ${cut(turn.text, most.said)}${calls.length ? `\nYou called: ${calls.join('; ')}` : ''}`);
    } else lines.push(`Result of ${names.get(turn.id) ?? 'a tool'}: ${cut(turn.text, most.found)}`);
  }
  // Newest first, until there is no more room; never starting halfway through a person's turn.
  const kept: string[] = [];
  let used = 0;
  for (let index = lines.length - 1; index >= 0; index--) {
    const line = lines[index]!;
    if (used + line.length > room && kept.length) break;
    kept.unshift(used + line.length > room ? cut(line, room) : line);
    used += line.length + 1;
  }
  return kept.join('\n');
}

export interface LocalAnswer {
  text: string;
  calls: Array<{ name: string; arguments: string }>;
}

/** What it answered, read kindly: JSON in a fence or with words around it is still read; anything else is just words. */
export function parseLocalAnswer(raw: string, most = 6): LocalAnswer {
  const text = raw.replace(/<think>[\s\S]*?<\/think>/g, '').trim();
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try {
      const value = JSON.parse(text.slice(start, end + 1)) as { say?: unknown; calls?: unknown };
      const calls = Array.isArray(value.calls)
        ? value.calls.slice(0, most).flatMap((call: unknown) => {
            const { name, args } = (call ?? {}) as { name?: unknown; args?: unknown };
            return typeof name === 'string' ? [{ name: name.slice(0, 64), arguments: JSON.stringify(args && typeof args === 'object' ? args : {}) }] : [];
          })
        : [];
      return { text: typeof value.say === 'string' ? value.say.trim().slice(0, 2_000) : '', calls };
    } catch {
      // Not JSON after all: words.
    }
  }
  return { text: text.replace(/```[a-z]*|```/g, '').trim().slice(0, 2_000), calls: [] };
}

/** Writing the same few letters over and over: it won't stop by itself, and nothing after this is worth waiting for. */
export function runsAway(raw: string): boolean {
  const end = raw.slice(-160);
  if (end.length < 160) return false;
  for (let size = 1; size <= 26; size++) {
    const piece = end.slice(-size);
    if (end.endsWith(piece.repeat(Math.floor(160 / size)))) return true;
  }
  return false;
}
