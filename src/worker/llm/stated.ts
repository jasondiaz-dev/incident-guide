import {
  ROLES,
  SEVERITIES,
  type Incident,
  type Role,
  type Severity,
  type SuspectedChange,
  type SuspectStatus,
} from "../../shared/incident";
import { UNNAMED_WRITER, samePerson } from "../../shared/roles";
import { changeSha, prNumber, suspectUrls } from "../../shared/suspects";

/**
 * What a person actually stated, read from their latest message (and, for a short answer, the
 * Guide's question just before it). Llama 3.3 sets severity and roles nobody gave despite the
 * prompt (#31), so code decides what the record tools may set, as it does for resolving.
 */

const NUMBER_WORDS: Record<string, string> = { one: "1", two: "2", three: "3" };

/** "SEV2", "sev 1", "sev-two", "severity three". */
const SEV_MENTION = /\bsev(?:erity)?[\s-]*([1-3]|one|two|three)\b/gi;
/** "P1" as an alias for SEV1. */
const P_MENTION = /\bp([1-3])\b/gi;

/**
 * Curly apostrophes, as phones type them, read as straight ones, and Slack's `&lt;`, `&gt;` and
 * `&amp;` read as what was typed (a typed "->" arrives as "-&gt;"). `&amp;` goes last so
 * "&amp;gt;" isn't decoded twice. This runs on the whole text, before it is split into sentences,
 * because the ";" of "&gt;" would otherwise split an arrow from the level after it.
 */
function plain(text: string): string {
  return text
    .replace(/[‘’]/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

const NEGATION = /\b(?:not|no|never|nobody|cannot)\b|n't\b/i;
/** Where a clause ends, so "No, SEV2" and "not SEV1 but SEV2" still give SEV2. */
const CLAUSE_BREAK = /[.,;:!?]|\b(?:but|more like|rather|instead)\b/i;
/** How many words before a severity a negation still applies to it ("don't think it's a SEV1"). */
const NEGATION_REACH = 4;

/** True when the words just before `index`, in the same clause, negate what follows. */
function negated(text: string, index: number): boolean {
  const clause = text.slice(0, index).split(CLAUSE_BREAK).pop() ?? "";
  return NEGATION.test(clause.trim().split(/\s+/).slice(-NEGATION_REACH).join(" "));
}

/** The text's sentences, each marked when it asks something ("Who is IC?", "Is this a SEV1?"). */
function sentences(text: string): { text: string; asks: boolean }[] {
  return [...plain(text).matchAll(/[^.!?;\n]+[.!?;\n]*/g)].map(([sentence]) => ({
    text: sentence,
    asks: sentence.includes("?"),
  }));
}

/** "SEV0", "sev four", "severity 5", "P0": a level the scale doesn't have. */
const OFF_SEV_MENTION = /\bsev(?:erity)?[\s-]*(?:[04-9]|zero|four|five)\b/gi;
const OFF_P_MENTION = /\bp[04-9]\b/gi;

const ANOTHER_LEVEL = String.raw`(?:sev(?:erity)?[\s-]*(?:[1-3]|one|two|three)\b|p[1-3]\b)`;
/** What follows a level that has been replaced: "SEV1 -> SEV2". */
const ARROW_AFTER = new RegExp(String.raw`^\s*(?:-->|->|→|=>|⇒)\s*${ANOTHER_LEVEL}`, "i");
/** "SEV1 to SEV2". */
const TO_AFTER = new RegExp(String.raw`^\s*to\b\s*${ANOTHER_LEVEL}`, "i");
/** What precedes a level that has been replaced ("make it SEV2 instead of SEV1"). */
const REPLACED_AFTER = /(?:^|\W)(?:instead of|rather than)\s*(?:(?:a|an|the)\s+)?$/i;
/** "it was SEV2": old only beside a level marked as the new one (see `levelIn`). */
const WAS_BEFORE = /(?:^|\W)(?:was|were|used to be)\s*(?:(?:a|an|the)\s+)?$/i;
const FROM_BEFORE = /(?:^|\W)from\s*(?:(?:a|an|the)\s+)?$/i;
/** Only "from" between two levels: "to SEV3 from SEV2". */
const FROM_BETWEEN = /^\s*from\s*(?:(?:a|an|the)\s+)?$/i;
/** A level marked as the new one: the target of an arrow, or of a "to" that marks a change. */
const ARROW_BEFORE = /(?:-->|->|→|=>|⇒)\s*(?:(?:a|an|the)\s+)?$/;
const TO_BEFORE = /\bto\s*(?:(?:a|an|the)\s+)?$/i;
/** Or a clause that says only that the level is now current: "now it's SEV1", "and make it SEV1", "this one is SEV2". */
const NOW_CLAUSE = /^\s*(?:(?:and|so)\s+)?(?:now|now it'?s|it'?s now|make it|let'?s make it|this one(?:'s|\s+is))\s*(?:(?:a|an|the)\s+)?$/i;
/** A hypothetical, a guess or a range: no level in such a sentence is read as old (#13). */
const HEDGE =
  /\b(?:if|unless|once|when|may|might|could|maybe|perhaps|probably|possibly|anywhere|somewhere|range|between|depending|either)\b/i;
/**
 * A "when" or "once" that only says when to do it: "when you get a chance", "once you can", "when
 * possible". It isn't a hedge, so "Downgrade from SEV1 to SEV2 when you can" records SEV2. The
 * phrase must end its clause: only the end of the text or a punctuation mark may follow it, or
 * "please", "thanks" or "thank you" that itself ends the clause ("when you can, thanks"; "once you
 * can please verify recovery" is a condition). So "Once you can confirm payments recovered, ...", "when you're able
 * to verify" and "once you get a chance to confirm" are conditions and stay hedges, and so do a
 * bare "when ready" and "once ready".
 */
const DOER_TIMING =
  /\b(?:when|whenever|once)\s+(?:(?:(?:you|u)\s+(?:get|have)|you've\s+got)\s+(?:a\s+)?(?:chance|sec(?:ond)?|min(?:ute)?|moment)|(?:you|u)\s+can|(?:you're|you\s+are|u\s+r)\s+(?:ready|free|able)|possible|convenient)(?=\s*(?:(?:please|thanks|thank\s+you)\s*)?(?:$|[,.;:!?]))/gi;
/** Makes "SEV1 to SEV2" a change of level rather than a range ("I'd say SEV2 to SEV3"). */
const CHANGE_VERB =
  /\b(?:mov(?:e|es|ed|ing)|chang(?:e|es|ed|ing)|lower(?:s|ed|ing)?|rais(?:e|es|ed|ing)|bump(?:s|ed|ing)?|downgrad(?:e|es|ed|ing)|upgrad(?:e|es|ed|ing)|drop(?:s|ped|ping)?|(?:de-?)?escalat(?:e|es|ed|ing)|reduc(?:e|es|ed|ing)|increas(?:e|es|ed|ing)|go(?:es|ing)?|went|tak(?:e|es|en|ing)|took|switch(?:es|ed|ing)?)\b/i;
/** "Go ahead" is a go-ahead, not a change verb ("Should I go ahead and set a severity from SEV1 to SEV3?"). */
const GO_AHEAD = /\b(?:go(?:es|ing)?|went)\s+ahead\b/gi;
/** Holding a level off without a negation word ("hold off on SEV1", "wait for payments"). A bare "wait" doesn't. */
const DEFERRAL = /\b(?:hold(?:ing)? off|too early|wait(?:ing)?\s+(?:on|for|until|till|before|with)|premature)\b/i;
/**
 * A level, then a bare number: "sev1 -> 2", "sev 1 or 2", "sev 2-3", "sev1 — 2". Never read as a
 * level. A number that starts a quantity ("SEV1 - 1,200 customers", "SEV2 / 2% errors") isn't one,
 * and neither is a count or a clock time after a spaced dash or slash (`COUNT_AFTER`).
 */
const BARE_TARGET = /^\s*(?:-->|->|→|=>|⇒|--|—|to\b|or\b|\/|-|–)\s*(?:[1-3]|one|two|three)\b(?![.,]\d|\s*%)/i;
/**
 * A spaced dash or slash, then a count or a clock time, starts a description instead: "SEV1 - 3
 * regions down", "SEV2 - 2 of 4 providers", "Sev 2 – 1 customer escalated", "SEV1 - 3:05 onset",
 * "SEV2 - 2 pm start". A spaced "am" isn't a clock time, since it can be the verb ("sev 2 - 3 am
 * not sure"). The count is followed by "of" or a counted thing from a closed list
 * (regions, customers, hours…), never a verb or filler word ("sev 2 - 3 seems right", "sev 2 - 1
 * please", "sev 2 - 3 probably" stay bare numbers). People aren't on the list: "sev 2 - 3 people
 * think so" is a range and an opinion, which the list can't tell from a count of people, so "SEV2 -
 * 3 people paged" stays a bare number too. The arrow, "to" and "or" forms always stay bare numbers
 * ("sev1 -> 2 now", "SEV1 to 2 regions").
 */
const COUNT_NOUN =
  String.raw`(?:region|zone|az|dc|datacent(?:er|re)|customer|user|client|account|tenant|merchant|seller|partner|provider|vendor|bank|service|host|node|pod|server|machine|vm|instance|cluster|site|store|market|team|app|api|endpoint|database|db|shard|replica|queue|job|worker|broker|gateway|min(?:ute)?|hour|hr|day|week|sec(?:ond)?|ms|error|failure|outage|incident|ticket|complaint|payment|transaction|txn|request|feature|product|system|component|device|browser|platform|location|office|environment|env)(?:s|es)?|(?:countr|cit)(?:y|ies)`;
const COUNT_AFTER = new RegExp(
  String.raw`^\s+(?:--|—|\/|-|–)\s+(?:(?:[1-3]|one|two|three)\s+(?:of|${COUNT_NOUN})\b|[1-3](?::[0-5]\d|\s*pm\b))`,
  "i",
);

/** The last `count` words of `text`'s final clause. */
function lastWords(text: string, count: number): string {
  return (text.split(CLAUSE_BREAK).pop() ?? "").trim().split(/\s+/).slice(-count).join(" ");
}

/** The clause `before` ends in, and the one `after` starts with. */
function clauseBefore(before: string): string {
  return before.split(CLAUSE_BREAK).pop() ?? "";
}
function clauseAfter(after: string): string {
  return after.split(CLAUSE_BREAK)[0] ?? "";
}

/** What a person (or the Guide's reply) says about severity (#13). */
export type SeverityStated =
  | { kind: "level"; level: Severity }
  | { kind: "none" }
  | { kind: "unclear"; levels: Severity[] };

/** One severity mention and what its sentence says about it. */
type LevelMention = {
  /** The level, or null for one off the scale (SEV0, SEV4, P0), which only takes part in changes. */
  level: Severity | null;
  /** Negated or held off ("not SEV1", "hold off on SEV1"), or part of a negated change. */
  skipped: boolean;
  /** Part of a change that a negation or deferral cancelled ("Don't downgrade from SEV1 to SEV2"). */
  cancelled: boolean;
  /**
   * Replaced: after "from", "instead of" or "rather than", listed right after a level that follows
   * "instead of" or "rather than" ("rather than SEV1 or SEV2"), or before an arrow or "to" and a level.
   */
  changed: boolean;
  /** Rejected: after "instead of" or "rather than", directly or in the list that follows one. */
  rejected: boolean;
  /** After "was", "were" or "used to be". */
  was: boolean;
  /** Marked as the new level ("to SEV1" after a change verb, "-> SEV1", "now it's SEV1"). */
  newCue: boolean;
  /** Followed by a bare number ("sev1 -> 2", "sev 1 or 2"). */
  bareTarget: boolean;
};

/**
 * What joins two neighbouring levels into a list, each with an optional article after it: "word" is
 * "or", "and" or "nor" ("a SEV1 and a SEV2"), "symbol" is "/" or "&" ("SEV1/SEV2"), "commaWord" is
 * a comma and then one of the words ("SEV1, or SEV2"), and "comma" is a comma alone ("SEV1, SEV2").
 */
type ListJoin = "word" | "symbol" | "commaWord" | "comma";
const LIST_JOINS: [ListJoin, RegExp][] = [
  ["word", /^\s*(?:or|and|nor)\b\s*(?:(?:a|an|the)\s+)?$/i],
  ["symbol", /^\s*[/&]\s*(?:(?:a|an|the)\s+)?$/i],
  ["commaWord", /^\s*,\s*(?:or|and|nor)\b\s*(?:(?:a|an|the)\s+)?$/i],
  ["comma", /^\s*,\s*(?:(?:a|an|the)\s+)?$/i],
];
function listJoin(between: string): ListJoin | null {
  return LIST_JOINS.find(([, pattern]) => pattern.test(between))?.[0] ?? null;
}

/** Any severity named at all, on or off the scale, whether negated, held off, asked or old. */
const ANY_LEVEL = [SEV_MENTION, P_MENTION, OFF_SEV_MENTION, OFF_P_MENTION];
function namesLevel(text: string): boolean {
  return ANY_LEVEL.some((pattern) => text.search(pattern) >= 0);
}

/**
 * A comma, a dash or an opening bracket typed right before "instead of" or "rather than". The
 * lookbehind starts the match only at the start of the run, so a long run of spaces or commas
 * isn't retried from every position in it.
 */
const BEFORE_MARKER = /(?<![\s,(\[{–—-])[\s,(\[{–—-]+$/;

/**
 * True when a level is stated before the "instead of" or "rather than" that `before` ends with, in
 * the same stretch of the sentence: the trailing form "SEV2 rather than SEV1", not the leading
 * "Rather than SEV1, ...". The stretch runs back from the marker to the nearest "," ";" ":" "." "!"
 * or "?", except that a comma, a dash or an opening bracket right before the marker doesn't end it
 * ("SEV2, rather than SEV1" and "SEV2 (rather than SEV1)" are trailing too). The marker goes first,
 * since `CLAUSE_BREAK` would split on it. Any level counts here; `levelMentionsIn` then treats the
 * form as trailing only when the last level before the marker is other than a was, were or
 * used-to-be one.
 */
function statedBeforeMarker(before: string): boolean {
  const stretch = before.replace(REPLACED_AFTER, "").replace(BEFORE_MARKER, "");
  return namesLevel(stretch.split(/[.,;:!?]/).pop() ?? "");
}

/** A sentence's severity mentions, on and off the scale, in order. */
function levelMentionsIn(sentence: { text: string; asks: boolean }, questionsCount: boolean): LevelMention[] {
  const { text } = sentence;
  const found: { level: Severity | null; start: number; end: number }[] = [];
  for (const match of text.matchAll(SEV_MENTION)) {
    const number = NUMBER_WORDS[match[1]!.toLowerCase()] ?? match[1];
    found.push({ level: `SEV${number}` as Severity, start: match.index, end: match.index + match[0].length });
  }
  for (const match of text.matchAll(P_MENTION)) {
    found.push({ level: `SEV${match[1]}` as Severity, start: match.index, end: match.index + match[0].length });
  }
  for (const match of [...text.matchAll(OFF_SEV_MENTION), ...text.matchAll(OFF_P_MENTION)]) {
    found.push({ level: null, start: match.index, end: match.index + match[0].length });
  }
  found.sort((a, b) => a.start - b.start);
  const hedged = HEDGE.test(text.replace(DOER_TIMING, " "));
  /** Each change's old mention and the mention it changes to. */
  const changes: { old: number; target: number }[] = [];
  /** Per mention: whether a "to" after it marks it old, and whether "instead of" or "rather than" does. */
  const toChanges: boolean[] = [];
  const replaced: boolean[] = [];
  const mentions = found.map(({ level, start, end }, i): LevelMention => {
    const before = text.slice(0, start);
    const after = text.slice(end);
    const clause = clauseBefore(before);
    const verb = CHANGE_VERB.test(clause.replace(GO_AHEAD, " "));
    // A person's "from" always marks a change, and "to" does when "from" sits right before the old
    // level or a change verb is in its clause. In the Guide's reply both count only in a question
    // with a change verb ("Should I move it from SEV2 to SEV1?"), so a range it writes ("runs from
    // SEV1 to SEV3") isn't a change.
    const fromCounts = questionsCount ? sentence.asks && verb : true;
    const toCounts = questionsCount ? sentence.asks && verb : verb || FROM_BEFORE.test(before);
    toChanges[i] = toCounts && TO_AFTER.test(after);
    replaced[i] = REPLACED_AFTER.test(before);
    const changesToNext = ARROW_AFTER.test(after) || toChanges[i]!;
    if (changesToNext) changes.push({ old: i, target: i + 1 });
    if (i > 0 && fromCounts && FROM_BETWEEN.test(text.slice(found[i - 1]!.end, start))) {
      changes.push({ old: i, target: i - 1 });
    }
    // A person's level is the new one only when nothing in its clause negates or holds it off, and
    // nothing in its sentence hedges it.
    const whole = clause + clauseAfter(after);
    const cue =
      ARROW_BEFORE.test(before) ||
      (TO_BEFORE.test(before) && (verb || (toChanges[i - 1] ?? false))) ||
      NOW_CLAUSE.test(clause);
    return {
      level,
      skipped: negated(text, start) || DEFERRAL.test(lastWords(before, NEGATION_REACH)),
      cancelled: false,
      rejected: replaced[i]!,
      changed: replaced[i]! || (!hedged && (changesToNext || (fromCounts && FROM_BEFORE.test(before)))),
      was: (questionsCount || !hedged) && WAS_BEFORE.test(before),
      newCue: level !== null && !hedged && cue && !NEGATION.test(whole) && !DEFERRAL.test(whole),
      bareTarget: level !== null && BARE_TARGET.test(after) && !COUNT_AFTER.test(after),
    };
  });
  // "instead of", "rather than" and "was" also mark old the levels listed after theirs ("Rather
  // than SEV1 or SEV2, let's hold off", "The last two outages were SEV1 and SEV2").
  const joins = found.map(({ start }, i) => (i > 0 ? listJoin(text.slice(found[i - 1]!.end, start)) : null));
  /** Whether the list running on from mention `i` closes with "or", "and" or "nor" ("SEV1, SEV2 or SEV3"). */
  const closesAfter = (i: number) => {
    for (let k = i + 1; joins[k]; k++) if (joins[k] === "word" || joins[k] === "commaWord") return true;
    return false;
  };
  /**
   * Per replaced mention: whether a level came before its "instead of" or "rather than" in the same
   * stretch. The loop below clears it when the last level before the marker is a was, were or
   * used-to-be one.
   */
  const trailing = found.map(({ start }, i) => replaced[i]! && statedBeforeMarker(text.slice(0, start)));
  for (let i = 1; i < mentions.length; i++) {
    // A "was" level before the marker is past, so the marker's list runs on as in the leading form
    // ("Past incidents were SEV2, rather than SEV1, or SEV3" sets SEV3 aside too).
    if (trailing[i] && mentions[i - 1]!.was) trailing[i] = false;
    const join = joins[i];
    if (!join) continue;
    // Any of the joins lists a level after "was". After "instead of" or "rather than", a comma
    // more often starts the level meant instead ("Rather than SEV1, SEV2"), so a comma alone joins
    // only inside a list that closes later ("Rather than SEV1, SEV2 or SEV3"), and no comma joins
    // once a level came before the marker in the same stretch (`statedBeforeMarker`) and the last
    // level before the marker isn't a was, were or used-to-be one: "SEV2 rather than SEV1, or
    // SEV3" and "SEV2, rather than SEV1, or SEV3" leave SEV3 open.
    const commaJoins = !trailing[i - 1] && (join === "commaWord" || closesAfter(i));
    if (replaced[i - 1] && (join === "word" || join === "symbol" || commaJoins)) {
      replaced[i] = mentions[i]!.changed = mentions[i]!.rejected = true;
      trailing[i] = trailing[i - 1]!;
    }
    if (mentions[i - 1]!.was) mentions[i]!.was = true;
  }
  const cancel = (old: number, target: number) => {
    mentions[old]!.cancelled = mentions[target]!.cancelled = true;
    mentions[target]!.skipped = true;
  };
  // A negated or held-off change holds off its target too ("Don't downgrade from SEV1 to SEV2",
  // "Don't downgrade from P0 to P1").
  for (const [i, mention] of mentions.entries()) {
    if (!mention.skipped) continue;
    const after = text.slice(found[i]!.end);
    if (mentions[i + 1] && (ARROW_AFTER.test(after) || TO_AFTER.test(after))) cancel(i, i + 1);
    const between = i > 0 ? text.slice(found[i - 1]!.end, found[i]!.start) : "";
    if (FROM_BETWEEN.test(between)) cancel(i, i - 1);
  }
  // So does a change negated or held off anywhere earlier in its clause ("No need to downgrade from
  // SEV1 to SEV2", "Should I hold off on moving from SEV2 to SEV1?").
  for (const { old, target } of changes) {
    const clause = clauseBefore(text.slice(0, found[old]!.start));
    if (NEGATION.test(clause) || DEFERRAL.test(clause)) {
      cancel(old, target);
      mentions[old]!.skipped = true;
    }
  }
  return mentions;
}

/** Each sentence of the text with its severity mentions, a person's questions included. */
function mentionScan(text: string, questionsCount: boolean) {
  return sentences(text).map((sentence) => ({ sentence, mentions: levelMentionsIn(sentence, questionsCount) }));
}

/**
 * The level the text gives, leaving out negated or held-off ones ("not a SEV1", "hold off on SEV1")
 * and, from a person, ones they only ask about ("Is this a SEV1?"). The Guide's own suggestion is
 * often a question ("Should I set SEV1?"), so its questions count.
 *
 * A change of level records the level it moves to: a mention is old after "from", "instead of" or
 * "rather than", or before an arrow and a level, or before a "to" and a level when "from" sits
 * right before it or a change verb is in its clause ("from SEV1 to SEV2", "downgrade SEV1 to
 * SEV2"); in the Guide's reply, "from" and "to" count only in a question with a change verb.
 * "Instead of", "rather than" and "was" also cover the levels listed right after theirs ("rather
 * than SEV1 or SEV2"). After "was" a comma lists a level too; after "instead of" or "rather than"
 * it does only in a list that closes later with "or", "and" or "nor", and not at all once a level
 * came before the marker in the same stretch of the sentence, meaning with no "," ";" or ":"
 * between them other than a comma, a dash or an opening bracket right before the marker, unless
 * the last level before the marker is a was, were or used-to-be one. So "Rather than SEV1, SEV2"
 * gives SEV2, "SEV2 rather than SEV1, or SEV3" and "SEV2, rather than SEV1, or SEV3" leave two
 * levels, and "Past incidents were SEV2, rather than SEV1, or SEV3" sets all three aside in the
 * Guide's reply. A change negated or held off anywhere earlier in its clause records neither
 * level, and one whose old level is negated or held off records neither either, even when that
 * level is off the scale ("Don't downgrade from P0 to P1"). In a sentence that hedges ("if",
 * "could", "anywhere", "between"...) only "instead of" and "rather than" mark a level old, so a
 * hypothetical or range stays two levels; a "when" or "once" that only times the request ("when
 * you get a chance", "once you can") isn't a hedge. "Was" always
 * sets a level aside in the Guide's reply. In a person's message it does only beside a cancelled
 * change, or a level that is the target of an arrow or a change's "to" or whose clause opens with
 * just "now", "make it" or "this one is" ("it was SEV2, now it's SEV1"), with no negation or deferral in that
 * level's clause and no hedge in its sentence.
 * A negated or held-off "SEV1 to SEV3" counts as a cancelled change even when it is a range, in
 * the "to", arrow and "from" forms ("Not SEV1 to SEV3", "Not SEV1 -> SEV3"); "Not between SEV1 and
 * SEV3" and "Not SEV1 through SEV3" don't. A person's "was" level is also set aside beside a
 * level rejected by "instead of" or "rather than", directly or in its list, when every other level
 * in the message is old or a "was" level too: "It was SEV2 earlier. Rather than SEV2, SEV1 or
 * SEV3." gives none, while "It was SEV2 earlier. Rather than SEV2, SEV1 now" leaves SEV1 and SEV2.
 * The levels left are the candidates: none gives `none` (even when old ones were named), one gives
 * `level`, and two, a level off the scale (SEV0, SEV4, P0) or a bare-number shorthand ("sev1 -> 2")
 * give `unclear`. A level off the scale counts only as a candidate would: not when negated or held
 * off, rejected ("SEV2 instead of SEV0") or a "was" level set aside as above ("Last year's outage
 * was a P0. This one is SEV2."). As a change's old level it still counts, so "Downgrade from P0 to
 * P1" and "downgrade from SEV0 to SEV1" are unclear: whoever names P0 may be on a P0-P4 scale, where
 * P1 isn't our SEV1.
 */
function levelIn(text: string, { questionsCount }: { questionsCount: boolean }): SeverityStated {
  const all: LevelMention[] = [];
  for (const { sentence, mentions } of mentionScan(text, questionsCount)) {
    if (sentence.asks && !questionsCount) continue;
    all.push(...mentions);
  }
  const mentions = all.filter((mention) => mention.level !== null && !mention.skipped);
  const levels = (keep: (mention: LevelMention) => boolean) =>
    SEVERITIES.filter((severity) => mentions.some((mention) => mention.level === severity && keep(mention)));
  if (mentions.some((mention) => mention.bareTarget)) return { kind: "unclear", levels: levels(() => true) };
  // A cancelled change still names a new level, so a "was" beside it is old ("It was SEV2. Don't
  // bump it from sev2 to sev1.").
  const changeCancelled = all.some((mention) => mention.cancelled);
  // So is a "was" beside a rejected level when no other level is left, since the message is then
  // about what the level isn't ("It was SEV2 earlier. Rather than SEV2, SEV1 or SEV3."). With
  // another level left ("... Rather than SEV2, SEV1 now") the "was" stays, and the two are unclear.
  const onlyRejected =
    all.some((mention) => mention.rejected) && mentions.every((mention) => mention.changed || mention.was);
  const pastLevel = (mention: LevelMention) =>
    mention.was &&
    (questionsCount || changeCancelled || onlyRejected || mentions.some((other) => other !== mention && other.newCue));
  const setAside = (mention: LevelMention) => mention.changed || pastLevel(mention);
  const candidates = levels((mention) => !setAside(mention));
  // A level off the scale makes the result unclear unless it is negated or held off, rejected
  // ("SEV2 instead of SEV0") or a past level set aside as above ("Last year's was a P0. This one
  // is SEV2."). As a change's old level it still counts ("Downgrade from P0 to P1").
  const offScale = all.some(
    (mention) => mention.level === null && !mention.skipped && !mention.rejected && !pastLevel(mention),
  );
  if (offScale) return { kind: "unclear", levels: candidates };
  if (candidates.length === 0) return { kind: "none" };
  if (candidates.length === 1) return { kind: "level", level: candidates[0]! };
  return { kind: "unclear", levels: candidates };
}

// "Right" and "correct" count only on their own ("Right.", "that's correct"), not as the first
// word of a new report ("Right now checkout is down").
const AGREES =
  /^\s*(?:(?:yes|yep|yeah|yup|sure|ok(?:ay)?|agreed?|go ahead|go with (?:it|that)|do it|set it|sounds (?:right|good))\b|(?:that'?s )?(?:right|correct)\s*(?:[.,!]|$))/i;

/**
 * The severity the record may be set to: the level the message states, or, when the message names
 * no level and only agrees ("yes") right after the Guide suggested one, the one it suggested. An
 * agreement with a condition, a "later", a "wait" or a "hold off" ("yes if payments fail", "ok
 * wait") takes nothing from the Guide. A message that leaves two levels, names one off the scale
 * or gives a bare-number shorthand ("sev1 -> 2") is `unclear`: it records nothing and the Guide
 * asks which is meant. The rules are on `levelIn`.
 */
export function severitiesStated(message: string, previousGuideReply: string): SeverityStated {
  return takesGuideLevel(message)
    ? levelIn(previousGuideReply, { questionsCount: true })
    : levelIn(message, { questionsCount: false });
}

/**
 * Every level on the scale that `severitiesStated` reads on its way to its result, in `SEVERITIES`
 * order: the level it keeps, and the ones it sets aside (a change's old level, a rejected, negated
 * or "was" level, and one the person only asks about). It reads the same text: the message, and
 * the Guide's reply only when the message takes the Guide's level. `set_severity` refuses a call
 * for a named level other than the stated one without asking the judge (#13), while a level never
 * named still goes to the judge.
 */
export function severitiesNamed(message: string, previousGuideReply: string): Severity[] {
  const scans = [mentionScan(message, false)];
  if (takesGuideLevel(message)) scans.push(mentionScan(previousGuideReply, true));
  const named = new Set(scans.flat().flatMap(({ mentions }) => mentions.map(({ level }) => level)));
  return SEVERITIES.filter((severity) => named.has(severity));
}

/** A message that names no level of its own and only agrees takes the level the Guide gave. */
function takesGuideLevel(message: string): boolean {
  const text = plain(message);
  if (namesLevel(text)) return false;
  return agrees(message) && !CONDITION.test(text) && !MOVE_LATER.test(text) && !/\b(?:wait|hold(?:ing)? off)\b/i.test(text);
}

const ROLE_WORDS: Record<Role, RegExp> = {
  commander:
    /\b(ic|incident commander|commander|in charge|(run|running) (this|it|the (incident|response|show))|(taking|take|took) (point|command|the lead)|leading (this|the (incident|response)))\b/i,
  comms: /\b(comms?|communications?)\b/i,
  ops: /\b(ops|operations|hands[\s-]on)\b/i,
};

/** Words that agree or confirm without naming anyone: "Yes, SEV1" isn't an answer to "who is IC?". */
const AGREEMENT_WORDS =
  /\b(?:yes|yep|yeah|yup|sure|ok(?:ay)?|agreed?|please|thanks|go ahead|do it|set (?:it|that)|sounds (?:right|good)|that'?s (?:right|correct)|right|correct|confirmed?)\b/gi;

/** Words that point at the writer, for an answer such as "me" or "I'll take it". */
const FIRST_PERSON = new Set(["me", "myself", "mine", "i", "i'm", "i'll", "i've"]);

/**
 * The only other words a short answer may hold besides the name ("Priya is", "Sam's on it",
 * "I'll take it for now"). Anything else ("still checking the logs", "not sure") means the
 * message isn't naming anyone, so the role stays unassigned.
 */
const ANSWER_FILLER = new Set(
  "is am will can has have got it this that on for now be do take the lead and think probably here".split(" "),
);

/** At most this many words is a short answer to the Guide's question rather than a new report. */
const SHORT_ANSWER_WORDS = 8;

/** Lower-case words, with "Sam's" read as "Sam is". */
function words(text: string): string[] {
  return (plain(text).toLowerCase().match(/[\p{L}\p{N}']+/gu) ?? []).flatMap((word) =>
    word.endsWith("'s") ? [word.slice(0, -2), "is"] : [word],
  );
}

/** How a message can refer to `person`: their name's words, plus "I"/"me" when they wrote it. */
function referencesTo(person: string, writer: string): Set<string> {
  const refs = new Set(words(person).filter((word) => !ANSWER_FILLER.has(word)));
  if (person.trim().toLowerCase() === writer.trim().toLowerCase()) for (const word of FIRST_PERSON) refs.add(word);
  return refs;
}

/**
 * Small words that are never the person and may sit between two roles one person holds: "I'm IC
 * and on comms", "Sam is on comms and ops", "Ana will be handling comms and ops", "I'm IC and
 * coordinating comms", "I'm IC and responsible for comms".
 */
const LINKING_WORDS = new Set(
  (
    "is am are was were will be been being now also currently going to the our my on as in of for " +
    "handling handles handle covering covers cover owning owns own doing does do managing manages manage " +
    "running runs run taking takes take took leading leads lead has have had got can " +
    "coordinating coordinates coordinate driving drives drive heading heads head overseeing oversees oversee " +
    "supervising supervises supervise working works work responsible accountable"
  ).split(" "),
);

/** Right after a word, these mark it as someone being or doing something: "sam is", "ana will". */
const COPULAS = new Set("is are am was were will be has have can should would could".split(" "));

/** Where one part of a sentence ends and the next, with its own subject, begins. */
const CLAUSE_BREAKS = new Set([",", "but"]);

type Token = { word: string; raw: string; start: number; end: number };
type Span = { start: number; end: number };

/** Words that join two roles or two people: "IC and comms", "IC & comms", "IC/comms", "Sam + Ana". */
const AND_WORDS = new Set(["and", "&", "/", "+"]);

/** A sentence's words (lower case, "Sam's" as "sam"), commas and "&", "/", "+", with where each is. */
function tokens(text: string): Token[] {
  return [...text.matchAll(/[\p{L}\p{N}']+|[,&/+]/gu)].map((match) => ({
    word: match[0].toLowerCase().replace(/'s$/, ""),
    raw: match[0],
    start: match.index,
    end: match.index + match[0].length,
  }));
}

/**
 * Whether the word at `index` can be the person a role is about: "I" or "me", the person's own
 * name, a capitalised word ("Sam"), or a word followed by "is", "will" and the like ("sam is").
 * Any other word ("over" in "taking over as IC", "responsible") is passed over, so it can't
 * hide the person behind it.
 */
function couldBeAPerson(sentence: Token[], index: number, refs: Set<string>): boolean {
  const { word, raw } = sentence[index]!;
  if (refs.has(word) || FIRST_PERSON.has(word)) return true;
  if (CLAUSE_BREAKS.has(word) || AND_WORDS.has(word)) return false;
  if (LINKING_WORDS.has(word)) return startsAName(sentence, index);
  return /^\p{Lu}/u.test(raw) || COPULAS.has(sentence[index + 1]?.word ?? "");
}

/**
 * Whether a capitalised small word starts a name, as "Will" does in "IC to Will Smith": the next
 * word is capitalised too and isn't a small word, "I" or a role ("The IC").
 */
function startsAName(sentence: Token[], index: number): boolean {
  const next = sentence[index + 1];
  if (!/^\p{Lu}/u.test(sentence[index]!.raw) || next === undefined || !/^\p{Lu}/u.test(next.raw)) return false;
  return (
    ![CLAUSE_BREAKS, AND_WORDS, LINKING_WORDS, FIRST_PERSON].some((set) => set.has(next.word)) &&
    !ROLES.some((role) => ROLE_WORDS[role].test(next.raw))
  );
}

/**
 * Whether a possible person's only sign of being one is a capital letter. Such a word may just
 * describe the role, like "Current" in "Current IC is Sam".
 */
function onlyCapitalised(sentence: Token[], index: number, refs: Set<string>): boolean {
  const { word, raw } = sentence[index]!;
  return (
    !refs.has(word) && !FIRST_PERSON.has(word) && !/'s$/i.test(raw) && !COPULAS.has(sentence[index + 1]?.word ?? "")
  );
}

/** Whether a word starts a clause of its own: "I'm", "Priya's", or "Ana" in "Ana is on ops". */
function opensClause(sentence: Token[], index: number): boolean {
  const { word, raw } = sentence[index]!;
  if (["i'm", "i'll", "i've", "i'd"].includes(word) || /'s$/i.test(raw)) return true;
  const next = sentence[index + 1]?.word;
  if (next === undefined || ROLE_JOINERS.has(next)) return false;
  // "Ana is on ops", or a verb of its own: "I deal with comms".
  return COPULAS.has(next) || !(LINKING_WORDS.has(next) || AFTER_NAME.has(next));
}

/** Words that may follow a person without starting a clause: "Sam and Priya for now", "Ana too". */
const AFTER_NAME = new Set("too also both together today tonight now right here until till then again".split(" "));

/**
 * Whether the word at `index` can be part of a name: capitalised, a word of the person's own name
 * ("shah"), or a small word that starts one ("Will" in "Will Smith").
 */
function namePart(sentence: Token[], index: number, refs: Set<string>): boolean {
  const { word, raw } = sentence[index]!;
  if (CLAUSE_BREAKS.has(word) || AND_WORDS.has(word) || FIRST_PERSON.has(word)) return false;
  if (LINKING_WORDS.has(word)) return startsAName(sentence, index);
  return refs.has(word) || /^\p{Lu}/u.test(raw);
}

/** Words that may come between a role and the person named for it: "IC is Sam", "comms will be Ana". */
const BEFORE_NAME = new Set([...COPULAS, "now", "currently", "still", "also", "going", "to", "been", "being"]);

/** Words that join one role to the next for the same person: "IC and comms", "not IC but comms". */
const ROLE_JOINERS = new Set([...AND_WORDS, ",", "but"]);

/** Words that may sit in a correction between two roles: "I'm not IC, just on comms". */
const CORRECTION_WORDS = new Set(["just", "only", "instead", "rather"]);

/**
 * Only joiners and linking words between two roles: "I'm IC and on comms", "on comms and ops",
 * "IC, comms and ops", "I'm not IC, just on comms". A "not" before the first role doesn't carry
 * over, because negation stops at the comma or "but".
 */
function joinsRoles(between: Token[]): boolean {
  return (
    between.some((token) => ROLE_JOINERS.has(token.word)) &&
    between.every(
      (token) => ROLE_JOINERS.has(token.word) || LINKING_WORDS.has(token.word) || CORRECTION_WORDS.has(token.word),
    )
  );
}

/** Positions in `sentence` of the tokens from `from` up to `to`. */
function positions(sentence: Token[], from: number, to: number): number[] {
  return sentence.flatMap((token, i) => (token.start >= from && token.end <= to ? [i] : []));
}

/** Who a role mention is about, and, when that person comes after the role, where they end. */
type Subject = { words: Set<string>; endsAt?: number; denied?: boolean; actor?: Subject };

/**
 * Who a role mention is about, judged for `refs` (the person being assigned): the nearest
 * possible person before it in its clause ("Sam is IC", "I'm taking over as IC"), with anyone
 * joined to them by "and" at the start of the clause ("Sam and Ana are on comms"); or, with
 * nobody before it, the first possible person after it ("IC is Sam", "IC: Priya", and across
 * joined roles, "IC and comms: Sam"). A word before it that is only capitalised gives way to a
 * person named right after it ("Current IC is Sam"). The search stops at the previous or next role mention, so
 * in "Sam is IC and I'm on comms" the IC is Sam and comms is the writer, and it skips a person
 * the previous role already took from after it, so in "IC is Sam and comms is Priya" comms is
 * Priya. A role joined to the one before it with no new person ("I'm IC and on comms", "Sam is
 * on comms and ops", "I'm IC, comms and ops") has that role's subject, unless it names its own
 * right after it: in "Sam is IC and comms is Priya", comms is Priya.
 */
function subjectOf(sentence: Token[], mention: Span, mentions: Span[], refs: Set<string>): Subject {
  const previous = mentions.filter((other) => other.end <= mention.start).sort((a, b) => b.end - a.end)[0];
  const joined = previous ? positions(sentence, previous.end, mention.start).map((i) => sentence[i]!) : [];
  if (previous && joinsRoles(joined)) {
    if (namesItsOwn(sentence, mention, mentions, refs)) return subjectAfter(sentence, mention, mentions, refs);
    // The same person, though not always in the same tense: "I was IC and now on comms", "I'm IC
    // and was on comms".
    const shared = subjectOf(sentence, previous, mentions, refs);
    const between = joined.map((token) => token.word);
    const now = between.includes("now") || between.includes("currently");
    return { ...shared, denied: heldBefore(between) || (shared.denied === true && !now) };
  }
  const prior = previous ? subjectOf(sentence, previous, mentions, refs) : undefined;
  const before = positions(sentence, Math.max(previous?.end ?? 0, prior?.endsAt ?? 0), mention.start);

  // "I'm handing IC to Sam and taking comms": a role joined after a handoff goes to whoever
  // handed the first one over, unless it is handed on too ("and comms to Ana").
  if (prior?.actor && joinsRoles(before.map((i) => sentence[i]!)) && !namesItsOwn(sentence, mention, mentions, refs)) {
    const recipient = subjectAfter(sentence, mention, mentions, refs, { mode: "handed" });
    if (recipient.words.size > 0) return { ...recipient, actor: prior.actor };
    return handedTo(sentence, mention) ? { words: new Set() } : prior.actor;
  }

  // "I'm handing IC over to Sam": a role handed to someone is theirs, not the one handing it.
  // Handed "to" someone who can't be read ("to the next person"), it is nobody's yet.
  const breakAt = before.findLastIndex((i) => CLAUSE_BREAKS.has(sentence[i]!.word));
  if (before.slice(breakAt + 1).some((i) => HANDOFF_VERBS.test(sentence[i]!.word))) {
    const recipient = subjectAfter(sentence, mention, mentions, refs, { mode: "handed" });
    if (recipient.words.size > 0) {
      return { ...recipient, actor: subjectBefore(sentence, before, mention, mentions, refs) };
    }
    if (handedTo(sentence, mention)) return { words: new Set() };
  }
  return (
    introducedBy(sentence, before, mention, mentions, refs) ??
    subjectBefore(sentence, before, mention, mentions, refs) ??
    subjectAfter(sentence, mention, mentions, refs)
  );
}

/** Words that may say what a role covers at the end of a sentence: "Sam, the IC for this incident." */
const ROLE_SCOPE_WORDS = new Set(
  "for of on in at this that the today tonight now here incident response outage call bridge".split(" "),
);

/** Words that may describe a role in an opening "as" phrase: "As the acting IC, ...". */
const ROLE_DESCRIPTORS = new Set("acting interim new current temporary".split(" "));

/**
 * A role in an opening "as" phrase belongs to the person of the clause around it: "As IC, I'm
 * coordinating", "As the IC for this incident, Sam will", "Sam, as IC, is coordinating". So does
 * a role set off by commas right after a person: "Sam, the IC, is investigating", "I, the IC,
 * am", unless the commas list people ("Sam, the IC, and Ana").
 */
function introducedBy(
  sentence: Token[],
  before: number[],
  mention: Span,
  mentions: Span[],
  refs: Set<string>,
): Subject | undefined {
  const breakAt = before.findLastIndex((i) => CLAUSE_BREAKS.has(sentence[i]!.word));
  const lead = before.slice(breakAt + 1).map((i) => sentence[i]!.word);
  const introduced = lead.includes("as");
  const fits = introduced
    ? lead.every((word) => LINKING_WORDS.has(word) || ROLE_DESCRIPTORS.has(word))
    : lead.length > 0 && lead.every((word) => DETERMINERS.has(word));
  if (!fits) return undefined;
  // The person just before the phrase's comma, all of their name: "Sam Lee" in "Sam Lee, as IC".
  const afterPerson =
    breakAt >= 1 && sentence[before[breakAt]!]!.word === "," && couldBeAPerson(sentence, before[breakAt - 1]!, refs);
  const person = new Set<string>();
  for (let k = breakAt - 1; afterPerson && k >= 0; k -= 1) {
    const token = sentence[before[k]!]!;
    if (k < breakAt - 1 && !namePart(sentence, before[k]!, refs)) break;
    person.add(token.word);
  }
  // Up to the comma that closes the phrase, nobody else: "IC for this incident,".
  const rest = positions(sentence, mention.end, nextMention(mentions, mention.end)?.start ?? Infinity);
  const comma = rest.find((i) => sentence[i]!.word === ",");
  const closed = comma !== undefined && !rest.some((i) => i < comma && couldBeAPerson(sentence, i, refs));
  if (!introduced) {
    if (!afterPerson) return undefined;
    // "Sam, the IC, is investigating": closed by a comma that doesn't go on to list people.
    const next = comma === undefined ? undefined : sentence[comma + 1]?.word;
    if (closed && next !== undefined && !AND_WORDS.has(next) && next !== "or") return { words: person };
    // "I report to Sam, the IC.": closed by the end of the sentence, with nothing after the role
    // but what it covers. In "Sam, the IC is out" the role starts a clause said to Sam.
    const ends =
      comma === undefined &&
      nextMention(mentions, mention.end) === undefined &&
      rest.every((i) => ROLE_SCOPE_WORDS.has(sentence[i]!.word));
    return ends ? { words: person } : undefined;
  }
  // "Sam, as IC, ...": the person just before the phrase.
  if (afterPerson) return { words: person };
  // "As IC, I'm coordinating": the person who opens the clause after the phrase's comma.
  if (!closed) return undefined;
  const opener = subjectAfter(sentence, sentence[comma!]!, mentions, refs, { mode: "named" });
  return opener.words.size > 0 ? opener : undefined;
}

/** The person a role is about found before it, among the tokens at `before`, if any. */
function subjectBefore(
  sentence: Token[],
  before: number[],
  mention: Span,
  mentions: Span[],
  refs: Set<string>,
): Subject | undefined {
  for (let n = before.length - 1; n >= 0; n -= 1) {
    const i = before[n]!;
    if (CLAUSE_BREAKS.has(sentence[i]!.word)) break;
    if (!couldBeAPerson(sentence, i, refs)) continue;
    const at = (k: number) => sentence[before[k]!]!;
    // Where the name ending at `k` starts: "Priya" in "Priya Shah".
    const nameStart = (k: number) => {
      if (namePart(sentence, before[k]!, refs)) while (k >= 1 && namePart(sentence, before[k - 1]!, refs)) k -= 1;
      return k;
    };
    // "Sam has taken over from me as IC", "Sam is replacing me as IC": the person the role passes
    // from isn't its holder, so look further back.
    if (nameStart(n) >= 1 && OUTGOING.test(at(nameStart(n) - 1).word)) {
      n = nameStart(n);
      continue;
    }
    if (onlyCapitalised(sentence, i, refs)) {
      // "Current IC is Sam", "New IC: Sam": a person named right after the role wins.
      const named = subjectAfter(sentence, mention, mentions, refs, { mode: "named" });
      if (named.words.size > 0) return named;
    }
    const subject = new Set<string>();
    let first = nameStart(n);
    for (let k = first; k <= n; k += 1) subject.add(at(k).word);
    // Joined people share the role only if they open the clause: in "IC is me and Sam is on
    // ops", the "me" belongs to IC, not to ops. A comma joins them only in a list that ends with
    // "and" ("Priya, Sam and Ana"); in "Priya, Sam is on comms" it may just address Priya.
    for (let sawAnd = false; ; ) {
      let last = first - 1;
      if (AND_WORDS.has(at(last)?.word ?? "")) {
        sawAnd = true;
        last -= at(last - 1)?.word === "," ? 2 : 1;
      } else if (at(last)?.word === "," && sawAnd) {
        last -= 1;
      } else {
        break;
      }
      if (last < 0 || CLAUSE_BREAKS.has(at(last).word) || LINKING_WORDS.has(at(last).word)) break;
      const start = nameStart(last);
      const beyond = start >= 1 ? at(start - 1).word : undefined;
      if (beyond !== undefined && !AND_WORDS.has(beyond) && !CLAUSE_BREAKS.has(beyond)) break;
      for (let k = start; k <= last; k += 1) subject.add(at(k).word);
      first = start;
    }
    // "I was IC yesterday", "I used to be IC": a role held before isn't theirs now. "I'm looking
    // for an IC": a role someone asks for isn't theirs either, nor is one they talk to ("I'm
    // talking to the IC").
    const between = before.slice(n + 1).map((k) => sentence[k]!.word);
    return {
      words: subject,
      denied: heldBefore(between) || between.some((word) => ASKING_WORDS.has(word)) || contacts(between),
    };
  }
  return undefined;
}

/** Verbs for dealing with whoever holds a role, with the role as their object: "I'll ping comms". */
const CONTACT_WORDS = new Set(
  (
    "ping pings pinging pinged page pages paging paged call calls calling called message messages messaging " +
    "messaged email emails emailing emailed contact contacts contacting contacted ask asks asking asked tell tells " +
    "telling told notify notifies notifying notified escalate escalates escalating escalated reach reaches " +
    "reaching reached brief briefs briefing briefed inform informs informing informed consult consults " +
    "consulting consulted dm text texts texting texted"
  ).split(" "),
);

/**
 * Verbs that deal with a role's holder only through "to", "with", "in" or "the" ("talking to the
 * IC", "update the IC"). With the bare role they can mean doing its work: "I'm coordinating comms".
 */
const CONTACT_THROUGH_WORDS = new Set(
  (
    "talk talks talking talked speak speaks speaking spoke chat chats chatting chatted coordinate coordinates " +
    "coordinating coordinated sync syncs syncing synced check checks checking checked update updates updating " +
    "updated report reports reporting reported loop loops looping looped"
  ).split(" "),
);

/** Words that may come before a role in its own right: "the IC", "our new IC". */
const DETERMINERS = new Set([..."the a an our my your their his her this that".split(" "), ...ROLE_DESCRIPTORS]);

/**
 * Whether the words between a person and a role make it someone they deal with, not a role they
 * hold: "talking to the IC", "I'll ping comms", "looping in the IC", "on a call with the IC". A
 * role with no "the" after "with" can be work they do ("I'll deal with comms"), so can a bare
 * role after "coordinating" and the like ("I'm coordinating comms"), and "on call" is a rota
 * ("I'm the on-call IC").
 */
function contacts(between: string[]): boolean {
  let k = between.length - 1;
  let determined = false;
  for (; k >= 0 && DETERMINERS.has(between[k]!); k -= 1) determined = true;
  if (determined && (between[k] === "with" || between[k] === "about")) return true;
  let through = determined;
  if (["to", "in", "with"].includes(between[k] ?? "")) {
    k -= 1;
    through = true;
  }
  const verb = between[k] ?? "";
  if (verb === "call" && between[k - 1] === "on") return false;
  return CONTACT_WORDS.has(verb) || (through && CONTACT_THROUGH_WORDS.has(verb));
}

/** Words between a person and a role that ask for someone to fill it: "I'm looking for an IC". */
const ASKING_WORDS = new Set(
  (
    "look looking looks need needs needed want wants wanted seek seeking seeks search searching find finding " +
    "wait waiting waits require requires required request requesting hire hiring without lacking missing"
  ).split(" "),
);

/** After "was" or "were", words that make it a current assignment: "Sam was made IC". */
const MADE_WORDS = new Set("made named appointed assigned given put picked chosen handed passed moved asked".split(" "));

/** Whether words between a person and a role put it in the past: "was", "used to be", "had been". */
function heldBefore(between: string[]): boolean {
  return between.some(
    (word, k) =>
      ((word === "was" || word === "were") && !MADE_WORDS.has(between[k + 1] ?? "")) ||
      (word === "used" && between[k + 1] === "to") ||
      (word === "had" && between[k + 1] === "been") ||
      word === "formerly" ||
      word === "previously",
  );
}

/** The first role mention that starts at or after `from`. */
function nextMention(mentions: Span[], from: number): Span | undefined {
  return mentions.filter((other) => other.start >= from).sort((a, b) => a.start - b.start)[0];
}

/**
 * Whether a role is followed straight away by its own person or by "is", "will" and the like:
 * "comms is Priya", "comms: Sam", "comms is still open". Then the role says who holds it, or that
 * nobody does, and doesn't share the subject of a role before it.
 */
function namesItsOwn(sentence: Token[], mention: Span, mentions: Span[], refs: Set<string>): boolean {
  const first = positions(sentence, mention.end, nextMention(mentions, mention.end)?.start ?? Infinity)[0];
  return first !== undefined && (COPULAS.has(sentence[first]!.word) || couldBeAPerson(sentence, first, refs));
}

/** Words right before someone a role passes from: "taken over from me", "replacing Sam". */
const OUTGOING = /^(?:from|for|replac(?:e|es|ing|ed)|reliev(?:e|es|ing|ed)|succeed(?:s|ing|ed)?)$/;

/** Verbs that hand a role to someone else: "I'm handing IC over to Sam", "I'll pass comms to Ana". */
const HANDOFF_VERBS =
  /^(?:hand(?:s|ing|ed)?|pass(?:es|ing|ed)?|giv(?:e|es|ing|en)|gave|transfer(?:s|ring|red)?|delegat(?:e|es|ing|ed)|assign(?:s|ing|ed)?)$/;

/** Words that may come between a handed-off role and "to": "handing IC over to Sam". */
const HANDOFF_PARTICLES = new Set(["over", "off", "on", "back", "across"]);

/** Whether "to" follows a role, past "over" and the like: "IC over to", "comms to". */
function handedTo(sentence: Token[], mention: Span): boolean {
  let i = sentence.findIndex((token) => token.start >= mention.end);
  while (i >= 0 && HANDOFF_PARTICLES.has(sentence[i]?.word ?? "")) i += 1;
  return i >= 0 && sentence[i]?.word === "to";
}

/**
 * The first possible person after a role, past any roles joined to it ("IC and comms: Sam"), with
 * anyone joined to them by "and" ("Comms: Sam and Priya") who doesn't start a clause of their own
 * ("IC is Sam and Priya is on comms"). In `mode` "named", only "is", "will be" and the like may
 * come before the person; in "handed", only "to" (after "over", "off" and the like), as in "IC
 * over to Sam".
 */
function subjectAfter(
  sentence: Token[],
  mention: Span,
  mentions: Span[],
  refs: Set<string>,
  { mode = "any" }: { mode?: "any" | "named" | "handed" } = {},
): Subject {
  for (let from = mention.end; ; ) {
    const next = nextMention(mentions, from);
    const after = positions(sentence, from, next?.start ?? Infinity);
    if (next && joinsRoles(after.map((i) => sentence[i]!))) {
      from = next.end;
      continue;
    }
    let handedTo = false;
    let skipped = false;
    let denied = false;
    for (let n = 0; n < after.length; n += 1) {
      const i = after[n]!;
      const word = sentence[i]!.word;
      if (CLAUSE_BREAKS.has(word)) break;
      if (mode === "handed" && !handedTo) {
        if (word === "to") handedTo = true;
        else if (!HANDOFF_PARTICLES.has(word)) break;
        continue;
      }
      if (!couldBeAPerson(sentence, i, refs)) {
        if (mode === "handed" || (mode === "named" && !BEFORE_NAME.has(word))) break;
        if (!LINKING_WORDS.has(word)) skipped = true;
        // "IC isn't me", "IC is not Priya", "IC was me yesterday": the role isn't (now) the
        // person's after it. "IC is talking to me": the person only deals with whoever holds it.
        if (
          NEGATION.test(word) ||
          CONTACT_WORDS.has(word) ||
          CONTACT_THROUGH_WORDS.has(word) ||
          heldBefore(after.slice(n, n + 2).map((j) => sentence[j]!.word))
        ) {
          denied = true;
        }
        continue;
      }
      // "Comms owner is Sam", "IC for this incident is Sam": a lower-case word that is only a
      // possible person because "is" follows describes the role when a person comes after "is".
      if (!refs.has(word) && !FIRST_PERSON.has(word) && !/^\p{Lu}/u.test(sentence[i]!.raw)) {
        let k = n + 1;
        while (k < after.length && BEFORE_NAME.has(sentence[after[k]!]!.word)) k += 1;
        if (k > n + 1 && k < after.length && couldBeAPerson(sentence, after[k]!, refs)) continue;
      }
      const at = (k: number) => sentence[after[k]!]!;
      // Where the name starting at `k` ends: "Shah" in "Priya Shah".
      const nameEnd = (k: number) => {
        if (namePart(sentence, after[k]!, refs)) {
          while (k + 1 < after.length && namePart(sentence, after[k + 1]!, refs)) k += 1;
        }
        return k;
      };
      // Whether the person whose name ends at `k` starts a clause of their own ("and I handle
      // comms", "and Ana is on ops"), or has only small words between them and the next role
      // ("and Priya on comms"), so they belong to what follows.
      const startsNext = (k: number) =>
        opensClause(sentence, after[k]!) ||
        (next !== undefined &&
          after.slice(k + 1).every((j) => LINKING_WORDS.has(sentence[j]!.word) || AFTER_NAME.has(sentence[j]!.word)));
      // Past a word that wasn't taken for a person ("sam" in "IC is sam and I'm on comms", when
      // checking someone else), such a person belongs to the clause they start.
      if (skipped && startsNext(nameEnd(n))) break;
      const words = new Set<string>();
      let end = nameEnd(n);
      for (let k = n; k <= end; k += 1) words.add(at(k).word);
      // People joined by "and", or by commas in a list that ends with "and": "Priya, Sam and Ana".
      const listed: string[] = [];
      for (let k = end; ; ) {
        let start = k + 1;
        if (at(start)?.word === ",") start += 1;
        const viaAnd = AND_WORDS.has(at(start)?.word ?? "");
        if (viaAnd) start += 1;
        if (start === k + 1 || start >= after.length || !couldBeAPerson(sentence, after[start]!, refs)) break;
        const last = nameEnd(start);
        if (startsNext(last)) break;
        for (let j = start; j <= last; j += 1) listed.push(at(j).word);
        if (viaAnd) {
          for (const word of listed.splice(0)) words.add(word);
          end = last;
        }
        k = last;
      }
      return { words, endsAt: at(end).end, denied };
    }
    return { words: new Set() };
  }
}

/**
 * True when a sentence of the message gives `role` to `person`: it mentions the role without
 * asking ("Who is IC?") or negating ("I'm not IC"), and the mention is about that person
 * ("Sam is IC") or, for the writer, about "I" ("I'm IC").
 */
function givesRole(role: Role, person: string, message: string, writer: string): boolean {
  const refs = referencesTo(person, writer);
  return sentences(message).some((sentence) => {
    if (sentence.asks) return false;
    const mentions = roleMentions(sentence.text);
    const sentenceTokens = tokens(sentence.text);
    return mentions.some((mention) => {
      if (mention.role !== role || negated(sentence.text, mention.start)) return false;
      if (possessive(sentenceTokens, mention, refs) || conditional(sentenceTokens, mention, mentions)) return false;
      const subject = subjectOf(sentenceTokens, mention, mentions, refs);
      return !subject.denied && [...subject.words].some((word) => refs.has(word));
    });
  });
}

/**
 * Whether a role mention is possessive, naming something of whoever holds the role ("I'm the
 * IC's assistant", "on the incident commander's call") rather than who holds it. "'s" before a
 * person or a small word is "is": "IC's Sam", "IC's me", "IC's still Sam".
 */
function possessive(sentence: Token[], mention: Span, refs: Set<string>): boolean {
  const index = sentence.findIndex((token) => token.start < mention.end && token.end > mention.end);
  if (index < 0 || !/'s$/i.test(sentence[index]!.raw) || index + 1 >= sentence.length) return false;
  const { word: next, raw } = sentence[index + 1]!;
  // Only a name or "me" makes it "is": "backup" in "The IC's backup is me" is the IC's.
  return (
    !refs.has(next) &&
    !FIRST_PERSON.has(next) &&
    !/^\p{Lu}/u.test(raw) &&
    !BEFORE_NAME.has(next) &&
    !LINKING_WORDS.has(next) &&
    !AFTER_NAME.has(next) &&
    !NEGATION.test(next)
  );
}

/** Words that open a condition: "if Sam is out", "unless Sam wants it", "when I'm off". */
const CONDITION_WORDS = new Set(["if", "unless", "when", "whenever", "provided", "assuming"]);

/** Whether the token at `index` opens a condition, "in case" included. */
function opensCondition(sentence: Token[], index: number): boolean {
  const word = sentence[index]?.word;
  return CONDITION_WORDS.has(word ?? "") || (word === "case" && sentence[index - 1]?.word === "in");
}

/**
 * Whether a role mention is only offered on a condition, so nobody holds it yet: "If Sam is out,
 * I'm IC", "I'll be IC if Sam is unavailable", "Sam is IC and if needed I'll take comms". The
 * condition must open the sentence or sit in the role's own clause: in "I'm IC, let me know if you
 * need anything" or "I'm IC and will page Sam if needed" it belongs to something else.
 */
function conditional(sentence: Token[], mention: Span, mentions: Span[]): boolean {
  if (opensCondition(sentence, 0)) return true;
  // Back to the start of the role's clause.
  for (let i = sentence.findLastIndex((token) => token.end <= mention.start); i >= 0; i -= 1) {
    if (CLAUSE_BREAKS.has(sentence[i]!.word)) break;
    if (opensCondition(sentence, i)) return true;
  }
  // On to its end, where "and" starts a new clause unless another role follows it ("IC and on comms").
  for (let i = sentence.findIndex((token) => token.start >= mention.end); i >= 0 && i < sentence.length; i += 1) {
    const word = sentence[i]!.word;
    if (CLAUSE_BREAKS.has(word)) return false;
    if (opensCondition(sentence, i)) return true;
    if (AND_WORDS.has(word)) {
      let k = i + 1;
      while (k < sentence.length && LINKING_WORDS.has(sentence[k]!.word)) k += 1;
      if (!mentions.some((other) => other.start === sentence[k]?.start)) return false;
    }
  }
  return false;
}

/** Commander phrases that can lead another role instead: "in charge of comms", "taking point on ops". */
const LEADS = /^(?:in charge|(?:taking|take|took) (?:point|command|the lead))$/i;

/** What may sit between such a phrase and the role it leads: " of ", " on the ", " for our ". */
const LEADS_INTO = /^\s+(?:of|on|for|over)\s+(?:(?:the|our|all)\s+)?$/i;

/**
 * Where each role is mentioned in a sentence, in order. A role and another name for it side by
 * side, with only brackets, slashes or spaces between ("incident commander (IC)", "IC/incident
 * commander"), are one mention, so the second can't take a person from the next clause. A
 * commander phrase that leads another role ("I'm in charge of comms", "I'm taking the lead on
 * comms") isn't a mention of its own: it is about that role.
 */
function roleMentions(text: string): (Span & { role: Role })[] {
  return mergedMentions(text).filter(
    (mention, i, all) =>
      !(
        mention.role === "commander" &&
        all[i + 1] !== undefined &&
        LEADS.test(text.slice(mention.start, mention.end)) &&
        LEADS_INTO.test(text.slice(mention.end, all[i + 1]!.start))
      ),
  );
}

/** Each role mention, with a role and another name for it side by side merged into one. */
function mergedMentions(text: string): (Span & { role: Role })[] {
  const found = ROLES.flatMap((role) =>
    [...text.matchAll(new RegExp(ROLE_WORDS[role].source, "gi"))].map((match) => ({
      role,
      start: match.index,
      end: match.index + match[0].length,
    })),
  ).sort((a, b) => a.start - b.start);
  const merged: (Span & { role: Role })[] = [];
  for (const mention of found) {
    const last = merged[merged.length - 1];
    if (last?.role === mention.role && /^[^\p{L}\p{N},]*$/u.test(text.slice(last.end, mention.start))) {
      last.end = Math.max(last.end, mention.end);
    } else {
      merged.push({ ...mention });
    }
  }
  return merged;
}

/**
 * True when the message is a short answer naming `person`: their name ("Priya is", "priya"), or,
 * when `person` is the writer, a first-person answer ("me", "I'll take it").
 */
function answersWith(person: string, message: string, writer: string): boolean {
  const said = words(message.replace(SEV_MENTION, " ").replace(P_MENTION, " ").replace(AGREEMENT_WORDS, " "));
  if (said.length === 0 || said.length > SHORT_ANSWER_WORDS) return false;
  const refs = referencesTo(person, writer);
  let named = false;
  for (const word of said) {
    if (refs.has(word)) named = true;
    else if (!ANSWER_FILLER.has(word)) return false;
  }
  return named;
}

/** A clause that asks something yes-or-no when its sentence ends in "?": "Is Sam IC, or are you?" */
const YES_NO_OPENER = /^\s*(?:is|are|am|was|were|will|would|can|could|should|do|does|did|has|have)\b/i;

/**
 * Whether the Guide's reply asks about `role` ("Who is on comms?", "Let me know who is IC"), not
 * just mentions it ("Sam is IC. Who is on comms?" asks only about comms). Each clause counts on
 * its own, so "Sam is IC, who is on comms?" asks only about comms too.
 */
function askedAbout(role: Role, reply: string): boolean {
  return sentences(reply).some((sentence) =>
    sentence.text
      .split(/[,;]|\b(?:and|but)\b/i)
      .some(
        (clause) =>
          roleMentions(clause).some((mention) => mention.role === role) &&
          (/\bwho\b|\?/i.test(clause) || (sentence.asks && YES_NO_OPENER.test(clause))),
      ),
  );
}

/**
 * Whether `role` may go to `person`: a sentence of the message gives it to them ("I'm IC",
 * "Ana is on comms"), or the Guide just asked about the role and the message is a short answer
 * naming them ("Priya is", "me").
 */
export function roleStated(
  role: Role,
  person: string,
  message: string,
  previousGuideReply: string,
  author?: string,
): boolean {
  const writer = author ?? UNNAMED_WRITER;
  if (givesRole(role, person, message, writer)) return true;
  return askedAbout(role, previousGuideReply) && answersWith(person, message, writer);
}

const ROLE_TITLES: Record<Role, string> = { commander: "as incident commander", comms: "on comms", ops: "on ops" };

/**
 * What the latest message states that the record doesn't hold yet: one severity, and roles the
 * writer takes ("I'm IC", or "me" when asked). Llama 3.3 sometimes replies without recording
 * them (#33), so each step's instructions name what is still missing. Roles given to someone
 * else ("Sam is IC") aren't listed: telling which name goes with which role needs the model. A role
 * the writer holds, or has already been asked to confirm (#37), isn't listed either.
 */
export function statedButUnrecorded(
  record: Pick<Incident, "severity" | "roles"> & Partial<Pick<Incident, "proposedRoles">>,
  message: string,
  previousGuideReply: string,
  author?: string,
): string[] {
  const missing: string[] = [];
  const severity = severitiesStated(message, previousGuideReply);
  if (severity.kind === "level" && record.severity !== severity.level) missing.push(`severity ${severity.level}`);
  const writer = author ?? UNNAMED_WRITER;
  for (const role of ROLES) {
    const named = [record.roles[role], record.proposedRoles?.[role]?.person];
    const settled = named.some((name) => name !== undefined && samePerson(name, writer));
    if (!settled && roleStated(role, writer, message, previousGuideReply, author)) {
      missing.push(`${writer} ${ROLE_TITLES[role]}`);
    }
  }
  return missing;
}

// ---- Changes worth a look (#17) ----

/**
 * Words that make a sentence tentative ("maybe", "I think", "if", "working theory", "Sam says",
 * "I doubt"), or a request to look ("check PR 48", "can you look at the timeout deploy", "need to
 * verify"). Such a sentence decides nothing about a change.
 */
const HEDGES =
  /\b(?:maybe|might|could|possibl[ey]|probabl[ey]|perhaps|likely|unlikely|potential(?:ly)?|presumably|candidate|not sure|unsure|thinks?|guess(?:ing)?|i suspect|believes?|wonder(?:ing)?|seems?|looks like|appears?|if|whether|unless|in case|theory|hypothes[ie]s|assum(?:e|es|ing)|suppos(?:e|es|ing)|says|said|claims?|claimed|doubts?|need(?:s|ed)?\s+to|verify(?:ing)?|pending|suspected\s+(?:root\s+)?cause)\b|(?:^|[,:]\s*|\b(?:you|we|i|i'll|we'll|let's|let me|please|to|should|can|will|still|go)\s+)(?:check|look(?:ing)?\s+(?:at|into))\b/i;

/** A sentence that asks even without a question mark: "Was it PR 48", "Could the timeout deploy be it". */
const QUESTION_OPENER = /^\s*(?:is|are|was|were|could|would|should|did|does|do|has|have|might|may|will|can(?!\s+confirm))\b/i;

/** "Not ruled out", "hasn't been ruled out": back under suspicion. */
const NOT_RULED_OUT = /\b(?:not|never)\s+(?:been\s+|yet\s+)?ruled\s+out\b|n't\s+(?:been\s+|yet\s+)?ruled\s+out\b/i;

/** Saying a change isn't the cause, in words that carry their own "not": "isn't it", "not the cause". */
const NOT_IT =
  /\b(?:not|never|isn't|wasn't|aren't|weren't)\s+(?:it|the one|(?:the |a )?(?:root )?(?:cause|culprit|problem|issue)|related|relevant|involved|to blame)\b|\b(?:didn't|did not|doesn't|does not|couldn't|could not|can't|cannot)\s+(?:have\s+)?caused?\b|\bnothing to do with\b/gi;

/** Ruling a change out: "rule out", "unrelated". Counts only when not negated ("can't rule it out"). */
const RULE_OUT = /\brul(?:e|ed|es|ing)\s+(?:(?:it|that|this|them|those|these|both)\s+)?out\b|\bunrelated\b|\birrelevant\b|\bred herring\b/gi;

/** Putting a change back on the list: "reopen", "put it back". Counts only when not negated. */
const REOPEN = /\breopen(?:ed|s|ing)?\b|\bput\s+(?:(?:it|that|this|them)\s+)?back\b|\bback on the list\b|\bstill (?:a )?suspect(?:ed)?\b/gi;

/**
 * "Confirm" and its forms; "confirming" only with a cause after it ("confirming PR 48 as the
 * cause"), since "confirming PR 48 now" is a check under way. Counts only when not negated, and
 * only when the message says nothing else (see confirmsOnly): "PR #48 is confirmed deployed" and
 * "I confirmed PR #48 is safe" confirm something other than a cause.
 */
const CONFIRM = /\bconfirm(?:ed|s)?\b|\bconfirming\b(?=.*\b(?:cause|culprit)\b)/gi;
const CONFIRM_FORMS = /\bconfirm(?:ed|s|ing)?\b/gi;
/** "Mark PR 48 as the root cause": a bare confirm too, read the same way. */
const AS_CAUSE = /\bas\s+(?:(?:the|a|an|one|our)\s+)?(?:confirmed\s+)?(?:(?:root|main|real|actual)\s+)?(?:cause|culprit)\b/gi;

/**
 * Words that may stand around a bare confirm: who confirms ("I", "we"), "can", "please", "is",
 * "mark ... as", "the root cause", and the like. Any other word says what was confirmed
 * ("deployed", "safe"), who did ("Sam", "you"), or that it hasn't happened yet ("will", "let me",
 * "being"), so the message decides nothing.
 */
const CONFIRM_WORDS = new Set(
  (
    "i we i'm we're i've we've can please pls plz yes yep yeah yup ok okay sure go ahead so and also too then now " +
    "just finally officially definitely actually both well it this that it's that's is was are were been has have " +
    "'s the a as mark set record cause culprit root problem issue responsible thanks thx ty asap , & + /"
  ).split(" "),
);

/** Words the Guide adds when it offers or asks to confirm: "Would you like me to confirm PR #48?", "Let me know if I should". */
const OFFER_WORDS = new Set([
  ...CONFIRM_WORDS,
  ..."you me i'll i'd you'd will would should shall could do does want like to let know if ready for be".split(" "),
]);

/** After a bare confirm and a break, a follow-up: "PR 48 confirmed, rolling back", "Confirmed PR 48 so we're reverting". */
const FOLLOW_UP = new Set("rolling roll back reverting revert it now we're i'm we'll i'll we i will going to asap".split(" "));

/** Where a follow-up may start once the confirm is said: a comma, dash or full stop, "so", "and". */
const BREAK = /^(?:\s-\s|[,;:.!?—–\n]|so|and|then)$/;

/** In what confirmsOnly reads, the change being decided, and any other change named. */
const THIS_CHANGE = "\u0000";
const OTHER_CHANGE = "\u0001";

/**
 * After a confirm and a break, or "because", the reason for it (#55): "Confirm PR #48 as the
 * cause, the timeout change broke payments", "PR 48 confirmed, it caused the 5xx errors". It starts
 * with the change itself or a word pointing back at it, and says what the change caused (see
 * reasonEnd).
 */
const REASON_SUBJECTS = new Set([THIS_CHANGE, "it", "it's", "this", "that", "that's", "which"]);
/** What may stand between a reason's subject and its verb: "it's what caused", "it has been causing", "it definitely broke". */
const REASON_BETWEEN = new Set("is was has have had been definitely clearly certainly really actually indeed also obviously just what".split(" "));
/** A reason's verb, with the word it needs after it: "caused", "broke", "took down", "led to". */
const REASON_VERBS = new Map<string, string>([
  ..."caused causes causing broke breaks breaking triggered triggers triggering".split(" ").map((verb) => [verb, ""] as const),
  ..."took takes taking brought brings bringing".split(" ").map((verb) => [verb, "down"] as const),
  ..."led leads leading".split(" ").map((verb) => [verb, "to"] as const),
  ..."resulted results resulting".split(" ").map((verb) => [verb, "in"] as const),
]);

/** Slack writes emoji as ":white_check_mark:", and "+1" is a thumbs up: neither says anything. */
const SLACK_EMOJI = /:[a-z0-9_+'-]+:|(?<![\w+])\+1\b|\bthank you\b/gi;

/** What a cause is of: "the root cause of the 5xx errors", "the cause for this incident". */
const CAUSE_OF = /\b(cause|culprit)\s+(?:of|for)\s+((?:[\p{L}\p{N}'-]+\s*){1,4})(?=[.,;:!?)]|$)/giu;
/** Words that end what a cause is of and say more: "the cause once the rollback recovers", "the root cause would be premature". */
const NOT_AN_OBJECT = new Set(
  "is was are were be been would will should could can might may must once after when until before while if unless then but which who that so and yet later pending premature not no never".split(
    " ",
  ),
);

/**
 * What a change may be said to have caused, or be the cause of, for it to be this incident's cause:
 * "caused it", "the cause of the 5xx errors", "caused checkout to fail", "caused the errors we're
 * seeing". Words of a listed change's repository or title count too (see effectWords), and so do
 * status codes, "p99", "SEV1" and small numbers (see isEffect). Anything else ("caused a build
 * failure", "the cause of yesterday's incident", "the culprit on canary") may be some other
 * failure, so it decides nothing.
 */
const EFFECT_WORDS = new Set(
  (
    // Pointing words, articles and the like: "caused it", "the cause of all this", "the issue at hand", "in this case".
    "it this that these those all everything anything any the a an our its some most much many lot lots bulk whole entire thing things what " +
    "one case situation hand root cause " +
    "of in on for to at with from behind here now today today's current " +
    // The failure: "the 5xx errors", "the elevated error rate", "the SLO breach", "the 502 Bad Gateway errors".
    "incident incidents outage outages issue issues problem problems error errors errored erroring failure failures failed failing " +
    "spike spikes spiked latency slowness slow slowdown slowdowns timeout timeouts regression alert alerts alarm alarms page pages " +
    "degradation degraded downtime crash crashes crashed crashing breakage broken mess bad rate rates high higher elevated increase " +
    "increased jump jumps jumped drop drops dropped decline declines declined hung hanging unavailable slo sla breach breaches " +
    // Where it shows, and who sees it: "the payment API errors in prod", "the errors customers are seeing",
    // "what's happening", "the issue we're investigating", "checkout being down".
    "prod production site app http gateway service services api apis endpoint endpoints request requests call calls check checks " +
    "users customers everyone everybody people we we're we've are is was were been see sees saw seen seeing dealing " +
    "has have had being having happening getting hitting reporting reported noticed firing breaking working investigating investigation " +
    // "caused checkout to fail", "caused the site to go down", "caused requests to time out" (see TIMED_OUT).
    "fail fails break breaks broke go goes going went down hang hangs stall stalled throw throwing return returning " +
    "second seconds minute minutes " +
    // How sure, and to whom: "caused it for sure", "caused it entirely", "was the cause all along", "caused it guys".
    "sure entirely completely fully definitely clearly certainly really actually indeed unfortunately confirmed too also " +
    "again alone along itself right guys folks team either anymore though"
  ).split(" "),
);

/** "time out" as one word, so "time" alone (as in "that time") isn't an effect. */
const TIMED_OUT = /\btim(?:e|es|ed|ing)\s+out\b/gi;
/** When, for this incident: "this time", "this morning", "at 10:02". */
const THIS_TIME = /\b(?:this|today'?s)\s+(?:time|morning|afternoon|evening)\b|\bat\s+\d{1,2}(?::\d{2})?\s*(?:am|pm)?\b|\b\d{1,2}:\d{2}\b/gi;

/**
 * Words that place a failure at another time or place, or name another failure: "yesterday", "last
 * year", "two weeks ago", "back in March", "before", "on canary", "in the CI run", "locally", "the
 * load test", "the build failed", "tests are failing", "lint", "the previous incident". Around a
 * cause phrase (see namesCause), or in what a change caused, they make the cause some other one.
 */
const ELSEWHERE = new RegExp(
  [
    String.raw`\byesterday`,
    String.raw`\b(?:last|past)\s+(?:week|night|month|year|quarter|sprint|release|time|weekend|(?:mon|tues|wednes|thurs|fri|satur|sun)day)`,
    String.raw`\b(?:days?|weeks?|months?|years?)\s+ago\b`,
    String.raw`\bback\s+(?:in|then|when)\b`,
    String.raw`\b(?:in|since|during)\s+(?:jan(?:uary)?|feb(?:ruary)?|march|apr(?:il)?|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\b`,
    String.raw`\bpreviously\b|\bin\s+the\s+past\b|\b(?:before|once)\s*[.!]?\s*$`,
    String.raw`\b(?:staging|canary|canaries|qa|sandbox|locally|nightly|load[\s-]?test(?:s|ing)?|lint(?:er|ing)?|flak(?:y|e|es|iness))\b`,
    String.raw`\b(?:in|on|to|into|during|from)\s+(?:the\s+|a\s+)?(?:ci|dev|test|preview|local|e2e)\b`,
    String.raw`\b(?:build|ci|tests?)\s+(?:(?:is|was|are|were|has|went)\s+)?(?:fail\w*|break\w*|broke\w*|errors?|red)\b|\bbroke\s+(?:the\s+)?(?:build|tests?|ci)\b`,
    String.raw`\b(?:another|different|other|separate|previous|earlier|prior|older)\s+(?:\w+\s+)?(?:incident|outage|failure|issue|problem|bug|regression|page)s?\b`,
  ].join("|"),
  "i",
);

/**
 * Saying a failure isn't this incident's: "not this incident", "not these ones", "just not
 * today's", "not the ones we're seeing". A message that says so confirms no cause.
 */
const EXCLUDED =
  /\bnot\s+(?:(?:in|for|on|during|with|from)\s+)?(?:(?:this|these|today'?s|the\s+current|the\s+present|our\s+current)\s+(?:incident|outage|one|issue|problem|failure|error)s?\b|(?:these|today'?s)(?=\s*(?:[.,;:!?]|$))|(?:the\s+ones?|what)\s+(?:we|customers|users|people)(?:'re|'ve|\s+are|\s+have)?\s+(?:been\s+)?(?:see|seeing|saw|seen|getting|hitting)\b)/i;

/** Where what a change caused ends: "caused the 5xx errors, rolling back", "caused it and we reverted". */
const EFFECT_END =
  /[,;:.!?—–\n]|\s-\s|\b(?:and|or|plus|so|then|but|which|while|whereas|because|since|when|after|before|until|starting|started)\b|\bas\s+soon\s+as\b/i;

/** A change kind in how the change is named: "Deploy 3f9a2c1 confirmed" may say the deploy went out. */
const KIND_NOUN = /\b(?:deploy(?:s|ment)?|release|tag|updates?|rollout)\b/i;
/** A command to the Guide: "confirm the timeout deploy", "mark release v1.8.0 as confirmed". */
const COMMANDS = new Set(["confirm", "mark", "set", "record"]);
const LEAD_INS = new Set("yes yep yeah yup ok okay sure so and then now just please pls plz actually go ahead".split(" "));
/** Words before "caused by" that only say so ("Yes, it was caused by PR 48"), not what was caused. */
const SAYING_SO = new Set([...LEAD_INS, ..."no nope confirmed correct right agreed is was are were been be has have had".split(" ")]);

/**
 * Saying the change just before is the cause: "PR 48 was the cause", "PR 48 is our confirmed root
 * cause", "#48 caused it", "PR 48 is to blame", "PR 48 — that's it". Not "caused no errors", or
 * "that's it for PR 48". Counts only when not negated.
 */
const CAUSE_AFTER =
  /(?:\b(?:is|was|are|were|be|been)|'s)\s+(?:(?:definitely|clearly|certainly|really|actually|indeed)\s+)?(?:(?:the|a|one|our)\s+)?(?:confirmed\s+)?(?:(?:root|main|real|actual)\s+)?(?:cause|culprit)\b|\bcaused\b(?!\s+(?:no|zero|nothing|none)\b)|\bto blame\b|\b(?:that'?s|this is) (?:it|the one)\b(?!\s*[\p{L}\p{N}])/giu;
/** Saying the cause is the change just after: "the root cause is PR 48", "caused by PR 48". Counts only when not negated. */
const CAUSE_BEFORE = /\b(?:root\s+)?(?:cause|culprit)\s+(?:is|was)\b|\bcaused\s+by\b/gi;
/** What may stand between a change and the cause phrase after it: "PR 48 is definitely the cause", "PR 48 is what caused it". */
const BETWEEN_AFTER = new Set("it itself alone definitely clearly certainly really actually indeed also too then now confirmed is was what".split(" "));
/** What may stand between a cause phrase and the change after it: "the root cause is confirmed to be PR 48". */
const BETWEEN_BEFORE = new Set("confirmed to be definitely clearly certainly really actually indeed now officially the our".split(" "));
/** What may follow the change after a cause phrase: not "the cause is PR 48 not deploying". */
const TRAILING = new Set("too then now itself alone definitely confirmed indeed actually again".split(" "));

/** Words that are any sign of a cause, in the Guide's question: "Should I mark it as the cause?". */
const CAUSE_WORD = /\b(?:cause|culprit|caused|to blame)\b/i;

/**
 * Right before a change, words that say it isn't what was confirmed: "the cause is not PR 48",
 * "the provider rather than PR #48", "reverting PR 48 caused a second spike".
 */
const NOT_THIS =
  /(?:\b(?:not|never|no|nor|than|except|besides|instead\s+of|revert(?:ing|ed)?|roll(?:ing|ed)?\s+back|rollback|undo(?:ing)?)|n't)(?:\s+(?:of|the))*\s*$/i;

/** In the Guide's question, what it asked to do with a change. */
const ASKED: Record<SuspectStatus, RegExp> = {
  confirmed: /\bconfirm\w*|\b(?:the|a)\s+(?:root\s+)?cause\b|\bculprit\b/i,
  ruled_out: /\brul(?:e|ed|ing)\s+(?:\S+\s+){0,3}?out\b|\bunrelated\b/i,
  suspected: /\breopen\w*|\bback on the list\b|\bput\s+(?:\S+\s+){0,3}?back\b/i,
};

/**
 * A repository as people write it before a ref, "acme/checkout", and not part of a path or link.
 * Its owner has a letter, so a date ("12/05") isn't one, and it doesn't end in "." (the end of a
 * sentence).
 */
const REPO = String.raw`(?<![\w./-])(?=[a-z0-9-]*[a-z])[a-z0-9-]+\/[a-z0-9._-]*[a-z0-9_-]`;

/**
 * How a change is named by its ref: "PR 48", "#48", "pr#48", a SHA of 7 or more characters
 * ("commit 3f9a2c1"), a tag ("v1.8.0", "release 1.8.0"). A repository right before it is part of
 * the match: "acme/checkout PR #48", "acme/checkout#48", "acme/checkout v1.8.0".
 */
const REF_PATTERN = new RegExp(
  String.raw`(?:(?<repo>${REPO})(?:\s+|(?=#\d)))?(?:` +
    String.raw`\b(?:pr|pull request|pull)\s*#?\s*(?<pr>\d+)\b` +
    String.raw`|(?:(?<![\w/#])|(?<=${REPO}))#(?<hash>\d+)\b` +
    String.raw`|\b(?:(?:commit|deploy|sha)\s+)?(?<sha>(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40})\b` +
    String.raw`|(?:\b(?:release|tag)\s+)?(?<![\w.])(?<tag>v\d+(?:\.\d+){1,3}|\d+\.\d+\.\d+)(?!\w|\.\d))`,
  "gi",
);

/** Words after a title word that make it name a change: "the timeout deploy", "the health change". */
const CHANGE_NOUNS = new Set(
  "change changes deploy deploys deployment pr prs pull commit commits release fix patch update merge one".split(" "),
);

/** Title words too general to name a change. */
const COMMON_TITLE_WORDS = new Set(
  "about after again before change changes commit deploy merge release update updates added adds remove removes fixes fixed".split(" "),
);

/** Words that may stand with a change in a list without deciding anything: "PR 48 and the health change". */
const BARE_WORDS = new Set(["and", "both", "also", "the", "plus", "too", "as", "well", "&", "+", "/"]);
/** What may come between two changes listed together: "PR 48 and commit 3f9a2c1", "v1.8.0, PR 48". */
const JOINERS = new Set([",", "and", "&", "+", "/", "plus", "also", "both", "the"]);

/** Where one change's part of a sentence ends and the next one's begins. */
const SPLITTER = /,|;|:|—|–|\s-\s|\b(?:and|while|whereas|so|then|plus|or)\b/gi;

/**
 * Where a sentence names a listed change, and which ones it could be: none is some other change,
 * and more than one ("PR #48" when two repositories have one listed) can't be told apart.
 */
type Mention = {
  start: number;
  end: number;
  urls: string[];
  /** Where the ref itself starts, after a repository or Worker written before it. */
  refStart?: number;
};

/** Whether a mention can only be `change`. */
function namesOnly(mention: Mention, change: SuspectedChange): boolean {
  return mention.urls.length === 1 && mention.urls[0] === change.url;
}

/** The text with the mentions blanked out, so a repository, title word or SHA can't read as a decision. */
function blanked(text: string, mentions: Mention[]): string {
  let masked = text;
  for (const { start, end } of mentions) masked = masked.slice(0, start) + " ".repeat(end - start) + masked.slice(end);
  return masked;
}

/**
 * What the person's latest message says about `change`, one of the changes worth a look in
 * `listed`: that it is a cause (confirmed), that it isn't (ruled_out), or that it should be back
 * on the list (suspected). Null when it says nothing for sure. Llama 3.3 has acted on guesses
 * before (#31, #37), so mark_suspect may only set what this returns.
 *
 * A sentence counts only when it names the change: its ref ("PR 48", "#48", "pr#48"), a SHA
 * prefix of 7 or more characters, its tag, its link, or a word of its title that no other listed
 * change's title has and no listed repository's name has, followed by "change", "deploy" or the
 * like ("the timeout deploy"). A repository written right before a ref narrows it to the changes
 * listed in that repository ("acme/checkout PR #48", "acme/checkout#48", "acme/checkout commit
 * 3f9a2c1"), and its words are never read as the decision; a repository no listed change is in
 * names some other change. A Cloudflare change (#19) is named by its ref as listed ("config
 * d05a000", "rollback 41a0000", "deploy 41a0000"), a Worker or "Cloudflare account" before it
 * narrowing it the same way, or by a link it goes by (a deployment folded into its PR). A ref
 * that could be more than one listed change ("PR #48" when two repositories have one listed, or a
 * SHA prefix both share) decides nothing for any of them: the person has to name the repository.
 * It must state the decision ("rule out commit 3f9a2c1", "PR 48 was the cause", "put PR 48 back
 * on the list"); questions, negations and hedges ("maybe", "might", "not sure", "check") count for
 * nothing. Each change takes the words around it, so "PR 48 isn't it, commit 3f9a2c1 was the
 * cause" decides both, and a later sentence wins over an earlier one. The other way is agreeing
 * ("yes") right after the Guide named only this change, just as plainly, and asked to confirm it
 * or rule it out.
 */
export function suspectDecisionStated(
  message: string,
  previousGuideReply: string,
  change: SuspectedChange,
  listed: readonly SuspectedChange[],
): SuspectStatus | null {
  const titles = titleWords(listed);
  // A bare "confirm" counts only when the message says nothing else, and the Guide didn't just
  // ask to confirm something other than a cause ("Can you confirm PR #48 is deployed?").
  let bare: boolean | undefined;
  const confirms = () =>
    (bare ??= confirmsOnly(message, change, listed, titles) && !askedElse(previousGuideReply, change, listed, titles));
  // A message that says the failure isn't this incident's ("not these ones") confirms nothing,
  // and what it said before the confirm doesn't stand in for it.
  const excluded = EXCLUDED.test(plain(message));
  let stated: SuspectStatus | null = null;
  let dropped = false;
  for (const clause of decisionClauses(message)) {
    const decision = clauseDecision(clause, change, listed, titles);
    if (excluded && (decision === "confirmed" || decision === "said_confirm")) {
      [stated, dropped] = [null, true];
      continue;
    }
    stated = (decision === "said_confirm" ? (confirms() ? "confirmed" : null) : decision) ?? stated;
  }
  return stated ?? (dropped ? null : agreedTo(message, previousGuideReply, change, listed, titles));
}

/** A decision read from part of a message. "said_confirm" is a bare "confirm", which counts only as confirmsOnly says. */
type Decision = SuspectStatus | "said_confirm";

/** Sentences and the halves of "X but Y". A "." splits only before a space, so "v1.8.0" stays whole. */
function decisionClauses(text: string): string[] {
  return plain(text)
    .split(/(?<=[!?;])\s*|(?<=\.)\s+|\n+/)
    .flatMap((sentence) => sentence.split(/\s+but\s+/i))
    .map((clause) => clause.trim())
    .filter(Boolean);
}

function clauseDecision(
  clause: string,
  change: SuspectedChange,
  listed: readonly SuspectedChange[],
  titles: Map<string, string[]>,
): Decision | null {
  const parts = decide(clause, listed, titles);
  let stated: Decision | null = null;
  // Only a mention that can't be another listed change counts for it.
  parts?.mentions.forEach((mention, i) => {
    if (namesOnly(mention, change)) stated = parts.decided[i] ?? stated;
  });
  return stated;
}

/**
 * What a clause decides about each change it names: its mentions, the stretch each one's decision
 * is read from, and that decision. Null for a question or a hedge.
 */
function decide(
  clause: string,
  listed: readonly SuspectedChange[],
  titles: Map<string, string[]>,
): { mentions: Mention[]; segments: { start: number; end: number }[]; decided: (Decision | null)[] } | null {
  if (clause.includes("?") || QUESTION_OPENER.test(clause) || HEDGES.test(clause)) return null;
  const mentions = mentionsIn(clause, listed, titles);
  const masked = blanked(clause, mentions);
  const segments = segmentsOf(clause, mentions);
  const effects = effectWords(listed);
  // For what a change caused, each change named reads as a word no effect has: "caused the failures in PR 50".
  const marked = mentions.reduce(
    (text, { start, end }) => text.slice(0, start) + CHANGE_MARK.padEnd(end - start) + text.slice(end),
    clause,
  );
  const own = segments.map(({ start, end }, i) =>
    statedIn(
      masked.slice(start, end),
      { start: mentions[i]!.start - start, end: mentions[i]!.end - start },
      { clause: marked, start, end, lead: i > 0 ? segments[i - 1]!.end : 0, effects },
    ),
  );
  const bare = segments.map(({ start, end }) => wordsOf(masked.slice(start, end)).every((word) => BARE_WORDS.has(word)));
  const joined = (i: number) =>
    wordsOf(clause.slice(mentions[i]!.end, mentions[i + 1]!.start)).every((word) => JOINERS.has(word));

  // A change listed with no words of its own takes its neighbour's: "rule out PR 48 and commit
  // 3f9a2c1" (the one before), "PR 48 and commit 3f9a2c1 are unrelated" (the one after). A
  // neighbour that can't be told apart still lends its words.
  const decided = [...own];
  for (let i = 1; i < decided.length; i += 1) {
    if (decided[i] === null && bare[i] && joined(i - 1)) decided[i] = decided[i - 1] ?? null;
  }
  for (let i = decided.length - 2; i >= 0; i -= 1) {
    if (decided[i] === null && bare[i] && joined(i)) decided[i] = decided[i + 1] ?? null;
  }
  return { mentions, segments, decided };
}

/**
 * The decision a stretch of text states, with the change it is about blanked out at `at`. A cause
 * phrase counts only next to the change (see namesCause), and nothing confirms a change that has
 * "not", "rather than" or "reverting" right before it.
 */
function statedIn(text: string, at: { start: number; end: number }, around: Around): Decision | null {
  if (NOT_RULED_OUT.test(text)) return "suspected";
  // A rule-out said of something else ("Confirm PR 48 and rule out the provider") is passed over.
  // Said of this change but about another failure, time or place, it decides nothing.
  const rulings = [...text.matchAll(NOT_IT), ...[...text.matchAll(RULE_OUT)].filter((match) => !negated(text, match.index))];
  const ofThis = rulings.filter((match) => saidOf(text, match, at, around.effects));
  if (ofThis.length > 0) return ofThis.some((match) => ruledOutHere(match, at, around)) ? "ruled_out" : null;
  const said = (pattern: RegExp) => [...text.matchAll(pattern)].some((match) => !negated(text, match.index));
  if (said(REOPEN)) return "suspected";
  if (NOT_THIS.test(text.slice(0, at.start))) return null;
  if (namesCause(text, at, around)) return "confirmed";
  return said(CONFIRM) || said(AS_CAUSE) ? "said_confirm" : null;
}

/** Words that may stand between a change and a rule-out said of it: "PR 48 is definitely unrelated", "PR 48 can be ruled out". */
const RULED_BETWEEN = new Set(
  (
    "is was are were be been has have had can it it's itself alone also too both definitely clearly certainly really " +
    "actually indeed totally completely entirely absolutely obviously just simply now officially safely already honestly " +
    "pretty a an the total complete as safe fine ok okay to"
  ).split(" "),
);
/** Words that may come before "rule out" with the change after it: "we can rule out PR 48", "let's rule out PR 48". */
const RULING_LEAD = new Set([...LEAD_INS, ..."i we i've we've i'm we're let's can have has already also both safely definitely officially".split(" ")]);
/** Words that say a rule-out has a subject of its own after a break: "so it's not it", "and is unrelated". */
const PREDICATE = new Set("is was are were be been has have had can it it's".split(" "));
/** Breaks after which a rule-out may stand with no words of its own: "PR 48 — unrelated", "PR 48 shipped after, so not it". */
const LABEL_BREAK = /^(?:so|[:—–]|\s-\s)$/i;
const EFFECT_ENDS = new RegExp(EFFECT_END.source, "gi");

/**
 * Whether a rule-out in the stretch `text` is said of the change at `at`. After the change, with
 * only small words between: "PR 48 is definitely unrelated", "PR 48 can be ruled out", "PR 48 is
 * safe to rule out"; or after a break, of "it" or with no subject of its own: "PR 48 shipped last
 * week so it's not it", "PR 48 went out last night so rule it out", "PR 48 merged after the errors
 * started and is unrelated". Before the change, as a command or by "I" or "we": "rule out PR 48",
 * "we've ruled out PR 48", "the timeline rules out PR 48"; or of this incident's failure: "the
 * outage has nothing to do with PR 48". Not "Confirm PR 48 and rule out the provider", "PR 48 fixed
 * an unrelated bug", "PR 48 will be ruled out", "Sam ruled out PR 48" or "Let me rule out PR 48".
 */
function saidOf(text: string, match: RegExpMatchArray, at: { start: number; end: number }, effects: Set<string>): boolean {
  const index = match.index ?? 0;
  const end = index + match[0].length;
  const ruling = /^rul/i.test(match[0]);
  const it = /\bit\b/i.test(match[0]);
  if (index < at.start) {
    const gap = end <= at.start ? wordsOf(text.slice(end, at.start)) : [];
    const lead = text.slice(0, index);
    if (ruling) {
      return (
        gap.every((word) => word === "the" || word === "both") &&
        (/^rules/i.test(match[0]) || wordsOf(lead).every((word) => RULING_LEAD.has(word)))
      );
    }
    return gap.every((word) => ["to", "with", "from", "of", "the", "both"].includes(word)) && isEffect(lead, effects);
  }
  const between = text.slice(at.end, index);
  const last = [...between.matchAll(EFFECT_ENDS)].at(-1);
  const words = wordsOf(last ? between.slice(last.index + last[0].length) : between);
  if (!words.every((word) => RULED_BETWEEN.has(word) || (ruling && it && RULING_LEAD.has(word)))) return false;
  // After "and" and the like, a new subject or verb: not "PR 48 caused the outage and unrelated alerts".
  if (last && !it && !words.some((word) => PREDICATE.has(word)) && !(words.length === 0 && LABEL_BREAK.test(last[0]))) return false;
  // "rule out" after the change, with no "it", has an object of its own unless nothing follows: "so rule out the provider".
  return !ruling || it || /^ruled/i.test(match[0]) || wordsOf(text.slice(end).split(EFFECT_END)[0] ?? "").length === 0;
}

/** "Rule out PR 48 as a cause" or "PR 48 is unrelated when it comes to ...": what is left says what it is about. */
const RULED_AS = /^\s*(?:as\s+(?:(?:the|a|an|one|our)\s+)?(?:(?:root|main|real|actual|possible)\s+)?(?:cause|culprit|suspect)s?|when\s+it\s+comes)\b/i;
/** Asides after a rule-out that don't say what it is about: "for the time being", "imo", "please"; or a reason after "given". */
const RULED_ASIDES =
  /\b(?:as well|for good|for the time being|for the moment|in the end|in my (?:view|opinion)|imo|imho|afaict|afaik|tbh|anyway|please|pls|plz|thanks|thx|ty|asap|as far as (?:i|we) (?:can )?(?:tell|know|see)|(?:from|off) (?:the |our )?(?:suspect )?list|on (?:the )?timing)\b|\b(?:in favou?r of|based on|given|judging by)\b.*$/gi;
/** After a comma, a qualifier that says what a rule-out is about: "PR 48 is unrelated, at least on canary". */
const QUALIFIER = /^,\s*(?:at\s+least|as\s+far\s+as)\s+(?!(?:i|we)\b)/i;

/**
 * Whether a rule-out said of the change at `at` is about this incident. The words before the
 * change, or before the rule-out when it comes first, must not place it at another time or place
 * (see ELSEWHERE): not "On canary, PR 48 is unrelated" or "Yesterday we ruled out PR 48". And what
 * follows the rule-out (past the changes, for "rule out PR 48 and commit 3f9a2c1 ...") must be able
 * to be this incident's failure, as for a cause (see isEffect): "PR 48 didn't cause it", "PR 48 is
 * unrelated to the 5xx errors", "rule out PR 48 for now", but not "PR 48 didn't cause the build
 * failure", "PR 48 was a red herring that time", "Rule out PR 48 as the cause of the memory leak"
 * or "Ruling out PR 48 would be premature". A reason after a break is not read ("Rule out PR 48 —
 * it shipped last week"), except a qualifier after a comma ("PR 48 is unrelated, at least on canary").
 */
function ruledOutHere(match: RegExpMatchArray, at: { start: number; end: number }, around: Around): boolean {
  const { clause, start, lead, effects } = around;
  const index = match.index ?? 0;
  if (ELSEWHERE.test(clause.slice(lead, start + Math.min(index, at.start)))) return false;
  let rest = clause.slice(start + index + match[0].length);
  if (index < at.start) rest = rest.replace(CHANGES_NEXT, "");
  return ruleOutAppliesHere(rest, effects, index >= at.start);
}

function ruleOutAppliesHere(rest: string, effects: Set<string>, checkContinuation: boolean): boolean {
  rest = rest.replace(RULED_AS, "").replace(SLACK_EMOJI, " ").replace(RULED_ASIDES, " ");
  const cut = EFFECT_END.exec(rest)?.index ?? rest.length;
  const continuation = rest.slice(cut);
  // Read context attached to a descriptive rule-out, while allowing an explanation after a command.
  const attachedScope = /^(?:,\s*)?(?:when|while|which|whereas|in|on|during)\b/i.test(continuation);
  if (checkContinuation && attachedScope && ELSEWHERE.test(continuation)) return false;
  const qualifier = QUALIFIER.exec(continuation);
  const qualified = qualifier ? rest.slice(cut + qualifier[0].length).split(EFFECT_END)[0] ?? "" : "";
  return isEffect(rest.slice(0, cut), effects) && isEffect(qualified, effects);
}

/** What a change named in a clause stands in, for what it caused: see namesCause. */
type Around = {
  /** The clause, with each change named replaced by CHANGE_MARK. */
  clause: string;
  /** Where the change's own stretch (see segmentsOf) starts and ends in the clause. */
  start: number;
  end: number;
  /** Where the words before the change start: the end of the previous change's stretch. */
  lead: number;
  effects: Set<string>;
};

/** A word no effect has, standing in for a change named in what a change caused. */
const CHANGE_MARK = "Ω";

/** After a rule-out, the changes it names: "rule out [PR 48 and commit 3f9a2c1] for now", "unrelated [to PR 48]". */
const CHANGES_NEXT = new RegExp(
  String.raw`^\s*(?:(?:to|with|from|of)\s+)?(?:(?:both|the)\s+)*${CHANGE_MARK}(?:(?:\s|[,&+/]|\b(?:and|plus|the|both)\b)*${CHANGE_MARK})*`,
  "i",
);

/**
 * Whether the text says the change at `at` is the cause, with nothing between them: "PR 48 was
 * the cause", "#48 caused it", "the root cause is confirmed to be PR 48". Not "Root cause was the
 * provider and PR 48 just exposed it" or "Only PR 48 went out today and that's it". What it caused,
 * or is the cause of, must be able to be this incident (see isEffect): not "PR 48 caused a build
 * failure", "PR 48 was the cause of yesterday's incident", "PR 48 is the culprit on canary" or "PR
 * 48 caused the failures in PR 50". Neither may the words before the change, or the rest of its
 * stretch, place it at another time or place (see ELSEWHERE): not "On canary, PR 48 caused errors"
 * or "PR 48 caused errors when we deployed it to staging".
 */
function namesCause(text: string, at: { start: number; end: number }, around: Around): boolean {
  const { clause, start, end, lead, effects } = around;
  if (ELSEWHERE.test(clause.slice(lead, end))) return false;
  const unnegated = (pattern: RegExp) => [...text.matchAll(pattern)].filter((match) => !negated(text, match.index));
  const onlyWords = (stretch: string, allowed: Set<string>) => wordsOf(stretch).every((word) => allowed.has(word));
  return (
    unnegated(CAUSE_AFTER).some((match) => {
      if (match.index < at.end || !onlyWords(text.slice(at.end, match.index), BETWEEN_AFTER)) return false;
      // What follows, up to where the sentence moves on: "caused [the 5xx errors] and we rolled back".
      const caused = clause.slice(start + match.index + match[0].length).split(EFFECT_END)[0] ?? "";
      return isEffect(caused, effects);
    }) ||
    unnegated(CAUSE_BEFORE).some((match) => {
      const after = match.index + match[0].length;
      if (after > at.start || !onlyWords(text.slice(after, at.start), BETWEEN_BEFORE) || !onlyWords(text.slice(at.end), TRAILING)) return false;
      return isEffect(causedBefore(clause.slice(lead, start + match.index)), effects);
    })
  );
}

/**
 * What was caused, from the words before "caused by": those since the last break ("the 5xx errors
 * were"), or when they only say so, those before it ("Tests are failing, caused by PR 48", "The
 * lint job fails, which was caused by PR 48"). Empty when nothing before says what.
 */
function causedBefore(stretch: string): string {
  const pieces = stretch.split(EFFECT_END).map((piece) => wordsOf(piece).filter((word) => !SAYING_SO.has(word)));
  return pieces.findLast((words) => words.length > 0)?.join(" ") ?? "";
}

/**
 * Whether a bare "confirm" about `change` is all the message says. With the changes blanked out,
 * and leaving out what it decides about other changes ("rule out commit 3f9a2c1"), every word must
 * stand around the confirm ("Yes, PR 48 is confirmed", "please confirm PR 48 as the root cause of
 * the 5xx errors") or, after a break once the confirm is said, be a follow-up ("PR 48 confirmed,
 * rolling back") or the reason for it ("Confirm PR #48 as the cause, the timeout change broke
 * payments", see reasonEnd). So "I confirmed PR #48, it's safe", "Sam, please confirm PR 48" and
 * "Confirmed PR 48 and commit 3f9a2c1 both went out at 10:02" decide nothing. Neither do "Deploy
 * 3f9a2c1 confirmed" or "the timeout deploy is confirmed": a change named as a deploy or release is
 * confirmed only by a command ("confirm deploy 3f9a2c1", "mark the timeout deploy as confirmed").
 */
function confirmsOnly(
  message: string,
  change: SuspectedChange,
  listed: readonly SuspectedChange[],
  titles: Map<string, string[]>,
): boolean {
  const kept: string[] = [];
  const effects = effectWords(listed);
  let kindNamed = false;
  for (const clause of decisionClauses(message)) {
    const parts = decide(clause, listed, titles);
    const mentions = parts?.mentions ?? mentionsIn(clause, listed, titles);
    let text = blanked(clause, mentions);
    // Another change stays marked, so nothing it did reads as this one's reason ("the health change broke payments").
    for (const mention of mentions) {
      if (!mention.urls.includes(change.url)) text = text.slice(0, mention.start) + OTHER_CHANGE + text.slice(mention.start + 1);
    }
    parts?.decided.forEach((decision, i) => {
      if (decision === null || decision === "said_confirm") return;
      const { start, end } = parts.segments[i]!;
      text = text.slice(0, start) + " ".repeat(end - start) + text.slice(end);
    });
    for (const mention of mentions) {
      if (!mention.urls.includes(change.url)) continue;
      // The kind is in the ref, not the repository or Worker before it ("acme/release-api PR 48"). A
      // rollback (#19) is a mitigation, so "Rollback 41a0000 confirmed" or "41a0000 confirmed" says
      // it went out, however it is named.
      kindNamed ||= ROLLBACK_REF.test(change.ref) || KIND_NOUN.test(clause.slice(mention.refStart ?? mention.start, mention.end));
      text = text.slice(0, mention.start) + THIS_CHANGE + text.slice(mention.start + 1);
    }
    kept.push(text.replace(CAUSE_OF, causeOf(effects)));
  }
  // A time ("10:02") is one word, so a reason's "at 10:02" isn't split at its colon.
  const tokens =
    kept.join(" . ").replace(SLACK_EMOJI, " ").toLowerCase().match(/[\u0000\u0001]|\b\d{1,2}:\d{2}\b|[\p{L}\p{N}']+|\s-\s|[,;:.!?—–\n]/gu) ?? [];

  let confirmed = false;
  let named = false;
  let followUp = false;
  // The first word after "yes", "please" and the like, to tell a command from a statement.
  let first: string | undefined;
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    // Another change named says nothing about this one, as when it was blanked out.
    if (token === OTHER_CHANGE) continue;
    if (first === undefined && !BREAK.test(token) && !LEAD_INS.has(token)) first = token;
    if (token === THIS_CHANGE) named = true;
    else if (BREAK.test(token) || token === "because") {
      // Once the confirm is said, the reason for it may follow: "Confirm PR #48 as the cause, the timeout change broke payments".
      const opens = confirmed && named;
      const reason = opens ? reasonEnd(tokens, i + 1, effects) : -1;
      if (reason > i + 1) i = reason - 1;
      else if (token === "because") return false;
      followUp ||= opens;
    } else if (/^(?:confirm(?:ed|s|ing)?|cause|culprit)$/.test(token)) confirmed = true;
    else if (!CONFIRM_WORDS.has(token) && !(followUp && FOLLOW_UP.has(token))) return false;
  }
  if (kindNamed && !COMMANDS.has(first ?? "")) return false;
  return confirmed && named;
}

/**
 * Where a reason for a confirm that starts at `from` ends: at the next break, or -1 when the words
 * there aren't one. Its subject is the change ("the timeout change") or "it", "this", "that" or
 * "which"; its verb says the change caused something ("caused", "broke", "took down", "led to"),
 * with only small words between ("it's what caused"); and it says what the change caused, which
 * must be able to be this incident, as for a stated cause (see isEffect): "payments", "the 5xx
 * errors", "checkout at 10:02", "payments and checkout". Not "it broke" (the change itself may have
 * failed), "it broke the build", "it caused yesterday's outage", "it broke payments on canary", "it
 * caused the failures in PR 50", "it didn't break payments", "it was caused by the provider", or
 * anything said of another change or person ("the health change broke payments", "Sam broke
 * payments").
 */
function reasonEnd(tokens: string[], from: number, effects: Set<string>): number {
  let i = from;
  if (tokens[i] === "the" && tokens[i + 1] === THIS_CHANGE) i += 1;
  if (!REASON_SUBJECTS.has(tokens[i] ?? "")) return -1;
  i += 1;
  while (REASON_BETWEEN.has(tokens[i] ?? "")) i += 1;
  const particle = REASON_VERBS.get(tokens[i] ?? "");
  if (particle === undefined) return -1;
  i += 1;
  if (particle !== "") {
    if (tokens[i] !== particle) return -1;
    i += 1;
  }
  // "it was caused by the provider" says what caused the failure, not what the change caused.
  if (tokens[i] === "by") return -1;
  let end = effectEnd(tokens, i, effects);
  // More of what it caused after "and" or a comma: "broke payments and checkout", but not "broke payments, rolling back".
  while (end >= 0 && (tokens[end] === "and" || tokens[end] === ",")) {
    const more = effectEnd(tokens, end + 1, effects);
    if (more < 0) break;
    end = more;
  }
  return end;
}

/**
 * Where what a change caused, starting at `from`, ends: at the next break. -1 when there is
 * nothing there, it names a change, or it couldn't be this incident (see isEffect).
 */
function effectEnd(tokens: string[], from: number, effects: Set<string>): number {
  let end = from;
  while (end < tokens.length && !BREAK.test(tokens[end]!)) end += 1;
  const caused = tokens.slice(from, end);
  if (caused.length === 0 || caused.some((token) => token === THIS_CHANGE || token === OTHER_CHANGE)) return -1;
  return isEffect(caused.join(" "), effects) ? end : -1;
}

/**
 * "cause of the 5xx errors" reads as "cause", but not "cause of the outage would be premature" or
 * "cause of yesterday's incident": those keep their words, which then decide nothing.
 */
function causeOf(effects: Set<string>): (phrase: string, noun: string, object: string) => string {
  return (phrase, noun, object) => {
    const words = object.trim().toLowerCase().split(/\s+/);
    if (words.some((word) => NOT_AN_OBJECT.has(word) || word.endsWith("n't"))) return phrase;
    return isEffect(object, effects) ? noun : phrase;
  };
}

/** The words a change may be said to have caused: EFFECT_WORDS and the listed changes' repository and title words. */
function effectWords(listed: readonly SuspectedChange[]): Set<string> {
  const words = new Set(EFFECT_WORDS);
  for (const change of listed) for (const word of wordsOf(`${change.where} ${change.title}`)) words.add(titleKey(word));
  return words;
}

/**
 * Whether text could be this incident's failure: "the 5xx errors", "checkout timeouts", "500s",
 * "the p99 latency", "the SEV1", "the outage this morning", or nothing at all.
 */
function isEffect(text: string, effects: Set<string>): boolean {
  if (ELSEWHERE.test(text)) return false;
  const words = wordsOf(text.replace(TIMED_OUT, " timeout ").replace(THIS_TIME, " "));
  return words.every(
    (word) => /^(?:[,&+/]|\d{1,3}(?:s|ms|x)?|[45]xxs?|p\d{2,3}|sev\d)$/.test(word) || effects.has(word) || effects.has(titleKey(word)),
  );
}

/**
 * The stretch of the clause each mention's decision is read from: up to the commas around it, and
 * between two mentions, up to the last "and", comma or the like between them.
 */
function segmentsOf(clause: string, mentions: Mention[]): { start: number; end: number }[] {
  const cuts = mentions.slice(1).map((next, i) => {
    const from = mentions[i]!.end;
    const last = [...clause.slice(from, next.start).matchAll(SPLITTER)].at(-1);
    return last ? from + last.index : next.start;
  });
  return mentions.map((mention, i) => {
    const commaBefore = clause.lastIndexOf(",", mention.start - 1);
    const commaAfter = clause.indexOf(",", mention.end);
    return {
      start: Math.max(i > 0 ? cuts[i - 1]! : 0, commaBefore + 1),
      end: Math.min(i < cuts.length ? cuts[i]! : clause.length, commaAfter < 0 ? clause.length : commaAfter),
    };
  });
}

/** Lower-case words and the symbols that join them. */
function wordsOf(text: string): string[] {
  return text.toLowerCase().match(/[\p{L}\p{N}']+|[,&+/]/gu) ?? [];
}

/**
 * Where the text names a change, in order; one change named twice in a row ("PR 48 (the timeout
 * change)") is one mention. A listed change's link names just that change, whatever is in it.
 * Where a title word and a ref overlap ("the pricing PR 48"), only a change both could be counts.
 */
function mentionsIn(text: string, listed: readonly SuspectedChange[], titles: Map<string, string[]>): Mention[] {
  const links: Mention[] = [];
  const own = new Set(listed.map((change) => change.url));
  for (const change of listed) {
    // Its own link or another it goes by: a Cloudflare deployment folded into its PR keeps its link
    // (#19). A link that is still another listed change's own names that change, as in findSuspect.
    const urls = suspectUrls(change).filter((url, i) => i === 0 || !own.has(url));
    for (const url of urls) {
      for (let at = text.indexOf(url); url && at >= 0; at = text.indexOf(url, at + 1)) {
        // Only the whole link: ".../pull/4" isn't the start of ".../pull/48".
        if (/^\.?\w/.test(text.slice(at + url.length))) continue;
        // The rest of the link is part of it: ".../pull/48/files".
        const rest = /^[/?#][^\s,;)]*/.exec(text.slice(at + url.length))?.[0].length ?? 0;
        links.push({ start: at, end: at + url.length + rest, urls: [change.url] });
      }
    }
  }
  const literal = listedRefMentions(text, listed);
  const found: Mention[] = [];
  for (const match of text.matchAll(REF_PATTERN)) {
    const start = match.index;
    const end = start + match[0].length;
    // A ref read as listed is the more specific name: the "41a0000" in "rollback 41a0000" is the rollback's.
    if (literal.some((ref) => ref.start <= start && end <= ref.end)) continue;
    const kindNamed = /\b(?:commit|deploy|sha)\s+[0-9a-f]+$/i.test(match[0]);
    const repo = match.groups?.repo;
    found.push({
      start,
      end,
      urls: refTargets(match.groups ?? {}, listed, kindNamed),
      ...(repo ? { refStart: start + repo.length } : {}),
    });
  }
  found.push(...literal);
  for (const mention of found) qualifyByWhere(text, mention, listed);
  const words = [...text.matchAll(/[\p{L}\p{N}']+/gu)];
  words.forEach((word, i) => {
    const urls = titles.get(titleKey(word[0]));
    const noun = [i + 1, i + 2].find((k) => CHANGE_NOUNS.has(words[k]?.[0].toLowerCase() ?? ""));
    if (!urls || noun === undefined) return;
    const last = words[noun]![0].toLowerCase() === "pull" && words[noun + 1]?.[0].toLowerCase() === "request" ? noun + 1 : noun;
    found.push({ start: word.index, end: words[last]!.index + words[last]![0].length, urls });
  });

  const outside = found.filter((mention) => !links.some((link) => mention.start < link.end && link.start < mention.end));

  const mentions: Mention[] = [];
  for (const mention of [...links, ...outside].sort((a, b) => a.start - b.start || b.end - a.end)) {
    const previous = mentions.at(-1);
    if (previous && mention.start < previous.end) {
      // Two names for one stretch of text: only a change both could be.
      previous.urls = previous.urls.filter((url) => mention.urls.includes(url));
      previous.end = Math.max(previous.end, mention.end);
      continue;
    }
    const between = previous ? text.slice(previous.end, mention.start) : "";
    // A reason names the change again: "Confirm PR 48 as the cause because the timeout change broke payments" (#55).
    if (previous && sameTargets(previous, mention) && !new RegExp(`${SPLITTER.source}|\\bbecause\\b`, "i").test(between)) {
      previous.end = mention.end;
    } else {
      mentions.push({ ...mention });
    }
  }
  return mentions;
}

function sameTargets(a: Mention, b: Mention): boolean {
  return a.urls.length > 0 && a.urls.length === b.urls.length && a.urls.every((url) => b.urls.includes(url));
}

/**
 * The listed changes a ref could be: a PR number, a SHA prefix or a tag, in the repository named
 * before it when there is one (compared without case, as findSuspect does). A bare short id (not
 * "commit …" or "deploy …") could also be a listed rollback to that version (#19), which shares
 * its id with the deployment that first shipped the version: with both listed it decides nothing.
 */
function refTargets(
  groups: Record<string, string | undefined>,
  listed: readonly SuspectedChange[],
  kindNamed = false,
): string[] {
  const repo = groups.repo?.toLowerCase();
  const number = groups.pr ?? groups.hash;
  const sha = groups.sha?.toLowerCase();
  const tag = groups.tag === undefined ? undefined : bareTag(groups.tag);
  return listed
    .filter((change) => {
      if (repo !== undefined && change.where.toLowerCase() !== repo) return false;
      if (number !== undefined) return prNumber(change) === Number(number);
      if (sha !== undefined) {
        const own = changeSha(change) ?? (kindNamed ? undefined : rollbackId(change));
        return own !== undefined && (own.startsWith(sha) || sha.startsWith(own));
      }
      return tag !== undefined && change.kind === "release" && bareTag(change.ref) === tag;
    })
    .map((change) => change.url);
}

/** A rollback's ref, as cloudflare.ts writes it: "rollback 41a0000". */
const ROLLBACK_REF = /^\s*rollback\s/i;

/** The short version id of a rollback ("41a0000" for "rollback 41a0000"). */
function rollbackId(change: SuspectedChange): string | undefined {
  return /^rollback ([0-9a-f]{7,40})$/i.exec(change.ref.trim())?.[1]?.toLowerCase();
}

/**
 * A Worker or "Cloudflare account" written right before a ref, as the prompt names a Cloudflare
 * change whose ref another change shares ("acme-checkout deploy 41a0000"): part of the mention,
 * narrowing it to the changes listed there, as a repository does for REF_PATTERN (#19). Only a
 * listed `where` with no "/" counts; REF_PATTERN reads repositories itself.
 */
function qualifyByWhere(text: string, mention: Mention, listed: readonly SuspectedChange[]): void {
  const before = text.slice(0, mention.start);
  const wheres = [...new Set(listed.map((change) => change.where).filter((where) => where && !where.includes("/")))]
    .sort((a, b) => b.length - a.length);
  for (const where of wheres) {
    const escaped = where.trim().split(/\s+/).map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(String.raw`\s+`);
    const match = new RegExp(String.raw`(?<![\w/-])${escaped}(?:'s)?\s+$`, "i").exec(before);
    if (!match) continue;
    const there = new Set(listed.filter((change) => change.where.toLowerCase() === where.toLowerCase()).map((change) => change.url));
    const narrowed = mention.urls.filter((url) => there.has(url));
    // A Worker named before a GitHub ref ("the acme-checkout PR 48") says which service, not which change.
    if (narrowed.length === 0) return;
    mention.refStart = mention.start;
    mention.start = match.index;
    mention.urls = narrowed;
    return;
  }
}

/** A ref with a kind and a short id: "config d05a000", "rollback 41a0000", "deploy 4123456". */
const ID_REF = /^(config|rollback|deploy|commit) ([a-z0-9_-]+)$/i;
/** An id REF_PATTERN reads as a SHA: hex, with a digit and a letter. */
const READABLE_SHA = /^(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}$/i;

/**
 * The names REF_PATTERN can't read, of a change listed with one (#19): a Cloudflare audit entry
 * ("config d05a000", or its id alone when that has a letter and a digit), a rollback ("rollback
 * 41a0000", which shares its id with the deployment that first shipped the version, so the id
 * alone could be either; see refTargets), and a deploy or commit whose short id isn't read as a
 * SHA ("deploy 4123456", all digits).
 */
function unreadableNames(change: SuspectedChange): string[] {
  const [, kind, id] = ID_REF.exec(change.ref.trim()) ?? [];
  if (!kind || !id) return [];
  const lower = kind.toLowerCase();
  if (lower === "config") return /[a-z]/i.test(id) && /\d/.test(id) ? [`${lower} ${id}`, id] : [`${lower} ${id}`];
  if (lower === "rollback" || !READABLE_SHA.test(id)) return [`${lower} ${id}`];
  return [];
}

/**
 * Where the text names a listed change by one of its unreadable names, as written in the list
 * (without case, any spacing), each with every listed change that has that name.
 */
function listedRefMentions(text: string, listed: readonly SuspectedChange[]): Mention[] {
  const owners = new Map<string, string[]>();
  for (const change of listed) {
    for (const name of unreadableNames(change)) {
      const key = name.toLowerCase();
      owners.set(key, [...(owners.get(key) ?? []).filter((url) => url !== change.url), change.url]);
    }
  }
  const mentions: Mention[] = [];
  for (const [name, urls] of owners) {
    // ID_REF lets only letters, digits, "_" and "-" through, none of them special in a pattern.
    const pattern = new RegExp(String.raw`(?<![\w-])${name.split(" ").join(String.raw`\s+`)}(?![\w-])`, "gi");
    for (const match of text.matchAll(pattern)) {
      mentions.push({ start: match.index, end: match.index + match[0].length, urls });
    }
  }
  return mentions;
}

function bareTag(tag: string): string {
  return tag.replace(/^(?:release|tag)\s+/i, "").replace(/^v(?=\d)/i, "").toLowerCase();
}

/** A title word as compared: lower case, without a plural "s" ("timeouts" is "timeout"). */
function titleKey(word: string): string {
  const lower = word.toLowerCase().replace(/'s$/, "");
  return lower.length > 5 && lower.endsWith("s") ? lower.slice(0, -1) : lower;
}

/**
 * Words of 5 or more letters that only one listed change's title has, each with that change's
 * url. Words of any listed change's repository ("checkout" in acme/checkout) are left out: they
 * name a service, and in another repository's title they would take a verdict meant for this one.
 */
function titleWords(listed: readonly SuspectedChange[]): Map<string, string[]> {
  const repos = new Set(listed.flatMap((change) => (change.where.toLowerCase().match(/\p{L}+/gu) ?? []).map(titleKey)));
  const owners = new Map<string, Set<string>>();
  for (const change of listed) {
    for (const word of change.title.match(/\p{L}+/gu) ?? []) {
      const key = titleKey(word);
      if (word.length < 5 || COMMON_TITLE_WORDS.has(key) || repos.has(key)) continue;
      owners.set(key, (owners.get(key) ?? new Set()).add(change.url));
    }
  }
  const unique = new Map<string, string[]>();
  for (const [word, urls] of owners) if (urls.size === 1) unique.set(word, [...urls]);
  return unique;
}

/**
 * A plain "yes" right after the Guide named only this change and asked one thing about it ("Should
 * I confirm PR #48 as a cause?"): what it asked. Another listed change named only before the
 * question doesn't count against it, when the question names this one and no other. Not when the question offered a choice ("confirm
 * it or rule it out?"), asked to confirm something other than a cause ("Can you confirm PR #48 is
 * deployed?"), named the change in a way that could be another ("PR #48" with two
 * repositories' PR #48 listed), or the answer hedges, negates or asks back. What it asked is read
 * with the changes blanked out, so "v1.8.0" doesn't split a sentence and a repository's words
 * aren't read as the question.
 */
function agreedTo(
  message: string,
  reply: string,
  change: SuspectedChange,
  listed: readonly SuspectedChange[],
  titles: Map<string, string[]>,
): SuspectStatus | null {
  const text = plain(message);
  if (!reply.trim() || !AGREES.test(text) || text.includes("?") || HEDGES.test(text) || NEGATION.test(text)) return null;
  const question = plain(reply);
  const named = mentionsIn(question, listed, titles);
  if (!named.some((mention) => namesOnly(mention, change))) return null;
  // Another listed change in what the Guide said before asking ("Rollback 41a0000 is in place.
  // Should I confirm PR #48 as the cause?") doesn't make the question about it, when the question
  // names this change and no other. Otherwise ("Should I confirm it?") it might be about either.
  const inQuestion = named.filter((mention) => askingRanges(question, named).some(([from, to]) => mention.start >= from && mention.start < to));
  const asksOnlyThis = inQuestion.some((mention) => namesOnly(mention, change)) &&
    !inQuestion.some((mention) => mention.urls.some((url) => url !== change.url));
  if (!asksOnlyThis && named.some((mention) => mention.urls.some((url) => url !== change.url))) return null;
  const effects = effectWords(listed);
  const asking = askingIn(question, named, change, effects);
  const asked = asking.map((sentence) => sentence.text).join(" ");
  if (/\bor\b/i.test(asked)) return null;
  // "Was PR #48 the cause of yesterday's outage?" isn't about this incident (see askedOf for "the cause of the test failures?").
  const confirmsCause = asking.some((sentence) => sentence.about === "cause") && !ELSEWHERE.test(asked) && !EXCLUDED.test(asked);
  const rulesOut = [...asked.matchAll(new RegExp(ASKED.ruled_out.source, "gi"))].some((match) =>
    !negated(asked, match.index) &&
    !ELSEWHERE.test(asked.slice(0, match.index)) &&
    !EXCLUDED.test(asked) &&
    ruleOutAppliesHere(asked.slice(match.index + match[0].length), effects, true),
  );
  const what = (Object.keys(ASKED) as SuspectStatus[]).filter(
    (status) => ASKED[status].test(asked) && (status !== "confirmed" || confirmsCause) && (status !== "ruled_out" || rulesOut),
  );
  return what.length === 1 ? what[0]! : null;
}

/**
 * Whether the Guide's last reply asked something about `change` other than whether it is a cause
 * ("Can you confirm PR #48 is deployed?", "Did PR #48 reach production?"), and nothing about a
 * cause: then "PR 48 confirmed" answers that question.
 */
function askedElse(
  reply: string,
  change: SuspectedChange,
  listed: readonly SuspectedChange[],
  titles: Map<string, string[]>,
): boolean {
  const question = plain(reply);
  const named = mentionsIn(question, listed, titles);
  if (!named.some((mention) => mention.urls.includes(change.url))) return false;
  const asking = askingIn(question, named, change, effectWords(listed));
  return asking.some((sentence) => sentence.about === "else") && !asking.some((sentence) => sentence.about === "cause");
}

/**
 * The Guide's sentences that ask something ("?", or "let me know"), with the changes blanked out,
 * each with what it asks about `change` (see askedOf).
 */
function askingIn(
  question: string,
  named: Mention[],
  change: SuspectedChange,
  effects: Set<string>,
): { text: string; about: "cause" | "else" | null }[] {
  return askingSentences(question, named)
    .map(({ text, index }) => {
      const inside = named.filter((mention) => mention.start >= index && mention.start < index + text.length);
      const at = inside.filter((mention) => mention.urls.includes(change.url)).map((mention) => mention.start - index);
      return { text, about: askedOf(text, at, inside.length > at.length, effects) };
    });
}

/** The Guide's sentences that ask something ("?", or "let me know"), read with the changes blanked out. */
function askingSentences(question: string, named: Mention[]): { text: string; index: number }[] {
  return [...blanked(question, named).matchAll(/[^.!?;\n]+[.!?;\n]*/g)]
    .filter(([text]) => text.includes("?") || /\blet me know\b/i.test(text))
    .map(({ 0: text, index }) => ({ text, index }));
}

/** Where the Guide's asking sentences are, as [from, to) offsets. */
function askingRanges(question: string, named: Mention[]): [number, number][] {
  return askingSentences(question, named).map(({ text, index }) => [index, index + text.length]);
}

/**
 * What one of the Guide's asking sentences asks about the change it names at `at`: to confirm it
 * as a cause ("Should I confirm PR #48?", "Want me to mark it as the cause?", "Was PR #48 the
 * cause?"), or something else ("Can you confirm PR #48 is deployed?", "Did PR #48 reach
 * production?", "Is the cause the provider rather than PR #48?"). Null when it asks about
 * something or someone else, or to rule the change out or reopen it. A bare "Can you confirm?" or
 * "confirm it" may point back at a statement about anything ("PR #48 went live at 10:02. Can you
 * confirm?"), so it asks about a cause only with "as a cause".
 */
function askedOf(sentence: string, at: number[], others: boolean, effects: Set<string>): "cause" | "else" | null {
  if (at.some((index) => NOT_THIS.test(sentence.slice(0, index)))) return "else";
  const confirm = sentence.search(/\bconfirm/i);
  if (confirm >= 0) {
    // A lead-in before a comma isn't part of the request: "Given the timing, should I confirm PR #48?"
    const from = sentence.lastIndexOf(",", confirm) + 1;
    const part = sentence.slice(from);
    const words = wordsOf(part.replace(SLACK_EMOJI, " ").replace(CAUSE_OF, causeOf(effects)).replace(CONFIRM_FORMS, " "));
    const only = words.every((word) => OFFER_WORDS.has(word));
    if (only && (at.some((index) => index >= from) || CAUSE_WORD.test(part))) return "cause";
    return at.length > 0 || (only && !others) ? "else" : null;
  }
  const cause = CAUSE_WORD.exec(sentence);
  if (cause) {
    // A cause of something else isn't this incident's: "Should I mark PR #48 as the cause of the test failures?"
    if (!asksCauseOfThis(sentence, cause, effects)) return at.length > 0 ? "else" : null;
    return at.length > 0 || /\b(?:it|that|this)\b/i.test(sentence) ? "cause" : null;
  }
  return at.length > 0 && !Object.values(ASKED).some((asks) => asks.test(sentence)) ? "else" : null;
}

/**
 * Whether what the Guide asks a change caused, or is the cause of, could be this incident, read as
 * namesCause reads a statement: "Was PR #48 the cause of the 5xx errors?", "Was it caused by PR
 * #48?", not "Was PR #48 the culprit on canary?".
 */
function asksCauseOfThis(sentence: string, cause: RegExpExecArray, effects: Set<string>): boolean {
  const after = sentence.slice(cause.index + cause[0].length);
  if (/^caused$/i.test(cause[0]) && /^\s+by\b/i.test(after)) return isEffect(causedBefore(sentence.slice(0, cause.index)), effects);
  return isEffect(after.split(EFFECT_END)[0] ?? "", effects);
}

// ---- Status and follow-up work (#53) ----

/**
 * The statuses only a person's statement may move the incident to: identified says the cause is
 * known, and the first move to monitoring is the mitigation time the postmortem reports. Moving
 * back to investigating claims neither, so it needs no statement (see docs/DESIGN.md).
 */
export const STATED_STATUSES = ["identified", "monitoring"] as const;
export type StatedStatus = (typeof STATED_STATUSES)[number];

/** A sentence that asks even without a question mark: "Is the fix out", "What caused it". */
const ASKS_OPENER =
  /^\s*(?:is|are|was|were|could|would|should|did|does|do|has|have|had|might|may|will|can(?!\s+confirm)|what|why|how|which|who|where)\b/i;

/** A request to the Guide phrased as a question: "Can you move it to monitoring?", "Please add a follow-up?". */
const REQUEST_OPENER = /^\s*(?:(?:can|could|would|will)\s+you\s+(?:please\s+)?|please\s+)/i;

/**
 * Words that make a statement tentative: "maybe", "I think", "looks like", "might". Unlike HEDGES,
 * "check" and "look at" aren't here: "Rolled back, let me check the graphs" still says it is rolled back.
 */
const TENTATIVE =
  /\b(?:maybe|might|may|could|possibly|probably|perhaps|likely|unlikely|potentially|presumably|hopefully|apparently|supposedly|not sure|unsure|i think|i guess|i suspect|i believe|i wonder|wondering|seems?|looks like|appears?)\b/i;

/** Words that put a statement off until something happens: "if the rollback works", "once the fix is out". */
const CONDITION = /\b(?:if|unless|until|till|once|when|whenever|as soon as|in case|assuming|provided)\b/i;

/** "When" or "once" telling what happened rather than setting a condition: "errors stopped when we rolled back". */
const PAST_WHEN = /\b(?:when|once)\s+(?:we|i|they|you|he|she|someone|somebody)\s+\w+ed\b/gi;

/** Words before a statement that say it is still to come: "we'll have the fix deployed", "about to". */
const INTENT =
  /\b(?:will|won't|shall|should|would|going to|gonna|about to|plan(?:ning)? to|wants? to|needs? to|have to|has to|let's|let me|try(?:ing)? to|waiting|wait for|soon)\b|'ll\b|'d\b/i;

/** Where one clause of a sentence ends and the next begins. */
const STATUS_CLAUSE_BREAK = /[,;]|\s[-–—]\s|[–—]|\b(?:but|because|since|though|although|while)\b/i;

/**
 * The clauses of a message that can state something. A sentence that asks ("?", "Is the fix out",
 * "What caused it") states nothing, nor does one that opens with a hedge ("I think …", "Maybe …")
 * or, when `conditions`, with a condition ("If the rollback works, …"). A request to the Guide
 * phrased as a question ("Can you move it to monitoring?") is returned apart, without its "can you",
 * for the moves and items it asks for by name.
 */
function statedClauses(text: string, { conditions }: { conditions: boolean }): { clauses: string[]; requests: string[] } {
  const clauses: string[] = [];
  const requests: string[] = [];
  for (const sentence of sentences(text)) {
    const body = sentence.text.replace(/[.!?;\n]+$/, "").trim();
    if (!body) continue;
    if (sentence.asks || ASKS_OPENER.test(body)) {
      const request = body.match(REQUEST_OPENER);
      if (request) requests.push(...body.slice(request[0].length).split(STATUS_CLAUSE_BREAK));
      continue;
    }
    if (TENTATIVE.test(body.split(STATUS_CLAUSE_BREAK)[0]!.split(/\s+/).slice(0, 3).join(" "))) continue;
    if (conditions && /^\s*(?:if|unless|once|when|whenever|until|as soon as|in case|assuming|provided)\b/i.test(body) && !opensWithPastWhen(body)) {
      continue;
    }
    clauses.push(...body.split(STATUS_CLAUSE_BREAK));
  }
  return { clauses: clauses.map((clause) => clause.trim()).filter(Boolean), requests: requests.map((clause) => clause.trim()).filter(Boolean) };
}

function opensWithPastWhen(text: string): boolean {
  return [...text.matchAll(PAST_WHEN)].some((match) => match.index === text.search(/\S/));
}

/** "When" asking for a time rather than setting a condition: "when did it take effect?". */
const ASKS_WHEN = /\bwhen\s+(?:did|does|do|was|were|is|are|will|would|can|could|should|has|have|had)\b/gi;

/** Whether a clause sets a condition on what it says, "when we rolled back" and "when did it" aside. */
function hasCondition(clause: string): boolean {
  return CONDITION.test(clause.replace(PAST_WHEN, " ").replace(ASKS_WHEN, " "));
}

/**
 * Whether a clause states what `patterns` match: not tentative, not on a condition, the match not
 * negated ("haven't rolled back"), and, when `intent`, not something still to come ("we'll have the
 * fix deployed").
 */
function statesIn(clause: string, patterns: readonly RegExp[], { intent }: { intent: boolean }): boolean {
  if (TENTATIVE.test(clause) || hasCondition(clause)) return false;
  return patterns.some((pattern) =>
    [...clause.matchAll(pattern)].some(
      (match) => !negated(clause, match.index) && !(intent && INTENT.test(clause.slice(0, match.index))),
    ),
  );
}

/** Things that fix or mitigate: "the fix", "a hotfix", "the rollback", "the revert". */
const FIX_NOUNS = "fix|hotfix|patch|rollback|roll-back|revert|mitigation|workaround|failover";

/** Saying a fix, rollback or mitigation is in place or took effect, or that the errors stopped. */
const MITIGATED: readonly RegExp[] = [
  // "rolled back", "rolled PR 48 back", "reverted PR 48", "failed over", "mitigated"
  /\brolled\s+(?:[\w#'-]+\s+){0,3}?back\b|\breverted\b|\bfailed\s+over\b|\bmitigated\b/gi,
  // "deployed the fix", "pushed a hotfix", "shipped the revert"
  new RegExp(
    `\\b(?:deployed|shipped|pushed|released|applied|rolled out|landed)\\s+(?:[\\w#'-]+\\s+){0,3}?(?:${FIX_NOUNS})(?:es|s)?\\b`,
    "gi",
  ),
  // "the fix is out", "rollback is done", "mitigation is in place", "the revert has landed", "fix deployed"
  new RegExp(
    `\\b(?:${FIX_NOUNS})(?:es|s)?(?:(?:\\s+(?:is|are|was|were|has been|have been|got)|'s)\\s+(?:now\\s+|already\\s+|finally\\s+|fully\\s+)?` +
      `(?:out|in(?!\\s+(?:progress|review|the\\b|a\\b|an\\b|flight|testing|staging|ci\\b|\\d))|live|deployed|done|complete|completed|finished|shipped|applied|rolled out|released|working|holding)` +
      `|\\s+(?:has|have|had)\\s+(?:now\\s+|already\\s+)?(?:finished|completed|landed|worked|gone out|shipped|taken effect|kicked in|deployed|rolled out)` +
      `|\\s+(?:now\\s+)?(?:done|complete|completed|finished|deployed|shipped|applied|live|landed|worked|took effect|kicked in))\\b` +
      `(?!\\s+to\\s+(?:staging|dev|test|canary|preview))`,
    "gi",
  ),
  // "disabled the flag", "turned off the new feature"
  /\b(?:disabled|turned off|switched off|flipped|killed)\s+(?:the\s+)?(?:[\w-]+\s+){0,2}?(?:flag|feature|toggle|kill switch)\b/gi,
  // "errors stopped", "error rate is back to normal", "5xx dropped to zero", "checkout recovered"; not "dropped to 80%"
  /\b(?:errors?|error rate|5xxs?|500s|failures?|timeouts?)\s+(?:have\s+|has\s+|are\s+|is\s+)?(?:now\s+|already\s+|finally\s+|all\s+)?(?:stopped|gone|cleared|subsided|recovered|disappeared|went away|(?:dropped(?:\s+back)?|back|down)\s+to\s+(?:zero|0|nothing|baseline|normal))\b|\bback to (?:normal|baseline)\b|\brecovered\b|\bworking again\b/gi,
];

/** Saying the fix hasn't worked: "the rollback didn't help", "errors are still happening". Nothing is in place yet. */
const NOT_WORKING =
  /\b(?:didn't|did not|doesn't|does not|hasn't|has not|haven't|have not|isn't|is not|wasn't|was not)\s+(?:help|work|fix|change|stop|improve|recover|make a difference)|\bstill\s+(?:fail|error|broken|down|seeing|getting|happen|timing out|throw|spik|high|elevated|5\d\d)|\b(?:errors?|failures?|5xxs?|500s|timeouts?)\s+(?:continue|persist|keep|are still|is still|(?:came|are|is) back(?!\s+(?:to|down)\b))|\bno (?:change|improvement|difference|effect)\b/i;

/** Saying the cause is known: "PR 48 was the cause", "caused by", "found it", "the timeout change broke payments". */
const CAUSE_KNOWN: readonly RegExp[] = [
  // "PR 48 was the cause", "confirm PR 48 as the root cause", "that's the cause"
  /(?:\b(?:is|was|are|were|been|as)|'s)\s+(?:(?:definitely|clearly|certainly|really|actually|indeed)\s+)?(?:(?:the|a|one|our)\s+)?(?:(?:root|main|real|actual)\s+)?cause\b/gi,
  // "the cause is the timeout change", "root cause: PR 48"
  /\bcause\s*(?:is|was|:|=)\s*(?!(?:still\s+)?(?:unknown|unclear|not\b|n't|a mystery|tbd|being|under|uncertain|undetermined))/gi,
  // "PR 48 caused it", "caused by the timeout change", "the culprit", "to blame"
  /\bcaused\b|\bculprit\b|\bto blame\b/gi,
  // "the timeout change broke payments", "PR 48 broke checkout"
  /\b(?:change|deploy|deployment|pr|commit|release|config|update|merge|migration|patch|\d+)\s+broke\b/gi,
  // "found it", "found the bug", "identified the cause", "tracked it down", "we know why"
  /\bfound\s+(?:it\b|the\s+(?:root\s+)?(?:cause|culprit|bug|problem|issue|regression)\b)|\bidentified\s+(?:the\s+)?(?:root\s+)?(?:cause|culprit|problem|issue|bug)\b|\b(?:tracked|pinned|nailed)\s+(?:it\s+)?down\b|\b(?:root\s+)?cause\s+(?:is\s+|has been\s+)?(?:identified|found|known|confirmed)\b|\b(?:we|i)\s+(?:now\s+)?know\s+(?:why|what\s+(?:it\s+is|caused|broke|happened)|the\s+(?:root\s+)?cause)\b/gi,
];

/** A clause about ruling something out, or still looking: "rule out PR 48 as the cause", "no idea what caused it". */
const CAUSE_UNKNOWN =
  /\brul(?:e|ed|es|ing)\s+(?:\S+\s+){0,4}?out\b|\bunrelated\b|\bred herring\b|\beliminat\w*|\bexclud\w*|\bunknown\b|\bunclear\b|\bno idea\b|\bnot (?:yet )?(?:known|clear)\b|\bfigur(?:e|ing) out\b|\b(?:look|looking|search|searching|hunt|hunting)\s+(?:for|into)\b|\btrying to\b|\binvestigat\w*|\bnarrow(?:ing)?\s+(?:it\s+)?down\b/i;

/**
 * Asking for a status by name: "move it to monitoring", "set the status to identified", "status:
 * monitoring", "we're in monitoring".
 */
const MOVE_TO =
  /\b(?:move|moved|moving|set|change|changed|switch|switched|put|mark|marked|update|updated|flip|go|going|bump)\b(?:\s+[\w']+){0,4}?\s+(?:to|as|into|in)\s+(?:the\s+)?(?:status\s+)?["']?(identified|monitoring)\b|\bstatus\s*(?:is|to|:|=|->|→|of)\s*["']?(identified|monitoring)\b|\b(?:we're|we are|it's|it is|now)\s+in\s+(identified|monitoring)\b/gi;

/**
 * Words that put a move asked for by name off until later: "we'll move to monitoring", "after the
 * deploy finishes", "in 10 minutes". "Let's" and "should" still ask for it now.
 */
const MOVE_LATER = /\b(?:will|won't|going to|gonna|about to|plan(?:ning)? to|soon|later|after|in \d+)\b|'ll\b/i;

/** The statuses a clause asks for by name. */
function movesIn(clause: string): StatedStatus[] {
  if (TENTATIVE.test(clause) || hasCondition(clause) || MOVE_LATER.test(clause)) return [];
  return [...clause.matchAll(MOVE_TO)]
    .filter((match) => !negated(clause, match.index))
    .map((match) => match.slice(1).find(Boolean)!.toLowerCase() as StatedStatus);
}

/**
 * The statuses the incident may move to, from the person's latest message: identified when it says
 * the cause is known ("PR 48 was the cause", "found it: the timeout change"), monitoring when it
 * says a fix, rollback or mitigation is in place or took effect ("rolled back", "the fix is out",
 * "errors stopped after the revert"), and either when it asks for it by name ("move it to
 * monitoring"). "Working on a fix" is neither. Questions, hedges, conditions, negations and steps
 * still to come count for nothing, and a message saying the fix didn't work gives no monitoring.
 * The other way is agreeing ("yes") right after the Guide asked about that one move, or, for
 * monitoring, whether the fix took effect ("Is the rollback in place?"). Llama 3.3
 * moved the status on guesses (#53), so set_status may only move to what this returns.
 */
export function statusesStated(message: string, previousGuideReply: string): StatedStatus[] {
  const { clauses, requests } = statedClauses(message, { conditions: true });
  const found = new Set<StatedStatus>();
  for (const clause of [...clauses, ...requests]) for (const status of movesIn(clause)) found.add(status);
  const working = !NOT_WORKING.test(plain(message));
  for (const clause of clauses) {
    if (!CAUSE_UNKNOWN.test(clause) && statesIn(clause, CAUSE_KNOWN, { intent: true })) found.add("identified");
    if (working && statesIn(clause, MITIGATED, { intent: true })) found.add("monitoring");
  }
  // A yes on a condition or for later ("Yes, once the rollback takes effect") puts the move off, as in movesIn.
  const asked = askedToMove(previousGuideReply);
  const text = plain(message);
  if (asked && agrees(message) && !hasCondition(text) && !MOVE_LATER.test(text)) found.add(asked);
  return STATED_STATUSES.filter((status) => found.has(status));
}

/** A plain "yes": agreeing, without asking back, hedging or negating. */
function agrees(message: string): boolean {
  const text = plain(message);
  return AGREES.test(text) && !text.includes("?") && !TENTATIVE.test(text) && !NEGATION.test(text);
}

/** What the Guide's reply asks, sentence by sentence: its questions, and sentences such as "Let me know if …". */
function askedIn(reply: string): string[] {
  return sentences(plain(reply))
    .filter((sentence) => sentence.asks || /\b(?:let me know|want me to|shall i|should i)\b/i.test(sentence.text))
    .map((sentence) => sentence.text);
}

/**
 * A question whether a fix took effect: "Is the rollback in place?", "Has the fix been deployed?",
 * "Did the revert help?". Not one about work on a fix ("Is anyone working on a fix?").
 */
const ASKED_FIX_IN = new RegExp(
  `^\\s*(?:is|are|has|have|did|was|were)\\b(?!.*\\b(?:working on|anyone|someone|there)\\b).*\\b(?:${FIX_NOUNS})(?:es|s)?\\b.*` +
    `\\b(?:in place|in(?!\\s+(?:progress|review|the works|flight|testing|staging))|out|done|complete|completed|finished|deployed|live|landed|applied|rolled out|working|holding|work|worked|help|helped|take effect|taken effect|kick in|kicked in)\\b`,
  "i",
);

/**
 * The one status the Guide's reply asks about, so that a "yes" moves to it: a move by name ("Should
 * I set the status to monitoring?"), or, for monitoring, whether the fix took effect ("Is the
 * rollback in place?"). Not when the question offers a choice ("…, or wait?") or sets a condition:
 * a "yes" to "When the rollback takes effect, should the status be set to monitoring?" agrees to a
 * move later, not now.
 */
function askedToMove(reply: string): StatedStatus | null {
  const named = new Set<StatedStatus>();
  for (const sentence of askedIn(reply)) {
    // The first clause of "Is the rollback in place, and if so, when did it take effect?".
    const fixIn = ASKED_FIX_IN.test(sentence.split(",")[0]!);
    const moves = /\bstatus\b|\b(?:move|set|change|switch|mark|put|update)\b/i.test(sentence)
      ? STATED_STATUSES.filter((status) => new RegExp(`\\b${status}\\b`, "i").test(sentence))
      : [];
    if (!fixIn && moves.length === 0) continue;
    if (/\bor\b/i.test(sentence) || hasCondition(sentence.replace(/\b(?:and\s+)?if so\b/gi, " "))) return null;
    if (fixIn) named.add("monitoring");
    for (const status of moves) named.add(status);
  }
  return named.size === 1 ? [...named][0]! : null;
}

/**
 * Naming follow-up work: "action item: add retries", "a follow-up to raise the timeout", "file a
 * ticket for the alert", "after the incident, add a canary", "so this doesn't happen again".
 */
const FOLLOW_UP_WORK =
  /\baction[\s-]?items?\b|\bfollow[\s-]?ups?\b|\bto-?dos?\b|\bpostmortem items?\b|\b(?:file|open|create|raise|log|cut|add)\s+(?:a|an)\s+(?:[\w-]+\s+)?(?:ticket|jira|issue|task)\b|\b(?:ticket|jira|task)\s+(?:for|to)\b|\bafter\s+(?:the|this)\s+(?:incident|outage)\s*(?:is\s+(?:over|resolved|done)\b|[,.]|$)|\bafter\s+this\s+is\s+(?:over|resolved|done)\b|\bonce\s+(?:this|the\s+incident|the\s+outage|things)\s+(?:is|are)\s+(?:over|resolved|done|stable|calm)\b|\bpost[\s-]?incident\b|\b(?:next (?:week|sprint)|long[\s-]term|longer[\s-]term|going forward|in (?:the )?future|permanent fix|proper fix|real fix)\b|\bso (?:this|it) (?:doesn't|does not|won't|can't|never) happens? again\b|\bto prevent (?:this|it|a repeat|recurrence)\b|\bremind (?:me|us) to\b/gi;

/** Saying there is nothing to follow up: "no action item needed", "not needed". */
const NOT_NEEDED = /\b(?:not needed|unnecessary|not required|no need|nothing to (?:do|track|follow))\b/i;

/** Whether the Guide's reply asks about adding follow-up work ("Should I add that as an action item?"), offering no choice. */
function askedAboutFollowUp(reply: string): boolean {
  const asked = askedIn(reply).filter((sentence) => /\baction[\s-]?items?\b|\bfollow[\s-]?ups?\b|\bto-?dos?\b|\btrack\b/i.test(sentence));
  return asked.length > 0 && !asked.some((sentence) => /\bor\b/i.test(sentence));
}

/**
 * Whether the person's latest message names follow-up work: an action item, a follow-up, a ticket,
 * or work for after the incident (see FOLLOW_UP_WORK). A request phrased as a question counts ("Can you
 * add an action item for retries?"); other questions, hedges and negations ("no follow-up needed")
 * don't. The other way is agreeing ("yes") right after the Guide asked whether to add it. Llama 3.3
 * added "Roll back PR #48" when nobody asked (#53), so add_action_item works only when this holds.
 */
export function actionItemStated(message: string, previousGuideReply: string): boolean {
  const { clauses, requests } = statedClauses(message, { conditions: false });
  const names = (clause: string) =>
    !TENTATIVE.test(clause) &&
    !NOT_NEEDED.test(clause) &&
    [...clause.matchAll(FOLLOW_UP_WORK)].some((match) => !negated(clause, match.index));
  if ([...clauses, ...requests].some(names)) return true;
  return askedAboutFollowUp(previousGuideReply) && agrees(message);
}

// ---- What the metrics may not decide (#19) ----

/**
 * Whether the person's latest message is about customer impact, or answers the Guide's question
 * about it. After reading the metrics, Llama 3.3 copied their numbers into the impact unasked
 * (#19), so in a turn that called query_metrics, set_impact works only when this holds. Only a
 * question counts from the Guide: its reply quoting the measured impact ("The measured impact so
 * far is 71 of 390 requests") isn't one, or the next "And now?" could copy the numbers again.
 */
export function impactStated(message: string, previousGuideReply: string): boolean {
  return /\b(?:impact\w*|affect\w*|customers?|users?)\b/i.test(message) ||
    askedIn(previousGuideReply).some((sentence) => /\bimpact\b/i.test(sentence));
}

/** A message that names UTC ("21:52 UTC", "21:52Z") gives its clock times in UTC. */
const NAMES_UTC = /\b(?:utc|gmt)\b|\d\s*z\b/i;
/** "20 minutes ago", "2 hrs ago", "an hour ago". */
const AGO = /\b(\d+|an?)\s*(minutes?|mins?|hours?|hrs?)\s+ago\b/gi;
/** How far a time may be from the relative one the person gave ("20 minutes ago") and still be it. */
const AGO_SLACK_MS = 2 * 60_000;

/**
 * Whether the message gives `iso` as a time: a clock time in `timeZone` ("13:52", "1:52 pm",
 * "01.52", or "2 pm" for a whole hour), or in UTC when the message names UTC; or, given the
 * message's `now`, a time some minutes or hours ago. Llama 3.3 resolved an incident at the
 * metrics' recovery minute, ten minutes before anyone said so (#19); a time that far back must be
 * one the person gave.
 */
export function clockTimeStated(message: string, iso: string, timeZone: string, now?: Date): boolean {
  const at = new Date(iso);
  if (!Number.isFinite(at.getTime())) return false;
  const text = plain(message);
  const zones = NAMES_UTC.test(text) ? [timeZone, "UTC"] : [timeZone];
  return zones.some((zone) => clockIn(text, at, zone)) || (now !== undefined && agoStated(text, at, now));
}

function agoStated(text: string, at: Date, now: Date): boolean {
  return [...text.matchAll(AGO)].some(([, count, unit]) => {
    const ms = (/^\d/.test(count!) ? Number(count) : 1) * (/^h/i.test(unit!) ? 3_600_000 : 60_000);
    return Math.abs(now.getTime() - ms - at.getTime()) <= AGO_SLACK_MS;
  });
}

/** Whether the text gives `at`'s clock time in `timeZone`. */
function clockIn(text: string, at: Date, timeZone: string): boolean {
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = new Intl.DateTimeFormat("en-US", { timeZone, hour: "numeric", minute: "2-digit", hourCycle: "h23" }).formatToParts(at);
  } catch {
    return false;
  }
  const hour = Number(parts.find((part) => part.type === "hour")?.value);
  const minute = parts.find((part) => part.type === "minute")?.value ?? "";
  const hours = [...new Set([hour, hour % 12 || 12])];
  const clock = hours.some((h) => new RegExp(String.raw`(?<![\d:.])0?${h}[:.]${minute}(?!\d)`).test(text));
  const wholeHour = minute === "00" && hours.some((h) => new RegExp(String.raw`(?<![\d:.])${h}\s*(?:[ap]\.?m\b|o'clock\b)`, "i").test(text));
  return clock || wholeHour;
}
