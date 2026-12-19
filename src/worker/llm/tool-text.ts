/**
 * The strings the record tools send the model (#13), so the prompt's rules and a tool's refusals
 * can be read and tested side by side. Templates mark each value as `{name}` and `fillText` fills
 * them, so this stays plain JSON with no functions in it.
 */
export const TOOL_TEXT = {
  set_severity: {
    already: "Severity was already {severity}.",
    set: "Severity set to {severity}.",
    changed: "Severity changed from {from} to {severity}.",
    noneGiven:
      "Nobody has given a severity. Don't set one. If they have said what is affected, suggest one level with a one-line reason taken from that impact, and ask them to confirm. If they haven't, ask what is affected instead of suggesting a level.",
    otherLevel: "They said {stated}, not {severity}.",
    twoLevels: "It isn't clear whether they mean {levels}. Don't set one: ask whether they mean {levels}.",
    offScale:
      "There is no such level: the scale is SEV1, SEV2 and SEV3. Don't set one: ask which of SEV1, SEV2 or SEV3 they mean.",
  },
} as const;

/** The template with each `{name}` replaced by its value. A placeholder with no value throws. */
export function fillText(template: string, values: Readonly<Record<string, string>>): string {
  return template.replace(/\{(\w+)\}/g, (placeholder, name: string) => {
    if (!Object.hasOwn(values, name)) throw new Error(`No value for ${placeholder} in "${template}"`);
    return values[name]!;
  });
}
