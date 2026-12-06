/**
 * Markdown transforms. Everything here is pure.
 *
 * Bodies are planned as *templates*: final markdown except that references to
 * other Linear issues are tokens, because their GitHub numbers aren't known
 * until apply time. The executor renders a template with whatever ID map it has
 * at that moment; the cross-reference pass re-renders with the full map.
 */

// ── Hidden markers ───────────────────────────────────────────────────────────

const MARKER_RE = /<!-- linear:([0-9a-f-]{36}) -->/gi;

export function marker(linearId: string): string {
  return `<!-- linear:${linearId} -->`;
}

/**
 * Returns the Linear uuid stamped into a GitHub issue/comment body, if any.
 * Ours is always the last one: a description can itself contain a marker
 * (e.g. text copied from a migrated issue), and that one must not win.
 */
export function parseMarker(body: string | null | undefined): string | null {
  if (!body) return null;
  const all = [...body.matchAll(new RegExp(MARKER_RE))]; // fresh regex: no shared lastIndex
  return all.length ? all[all.length - 1]![1]!.toLowerCase() : null;
}

// ── Reference tokens ─────────────────────────────────────────────────────────

/** `{{l2g:ref:<uuid>:<ENG-1>}}` → "#12", or "ENG-1" if not migrated yet. */
export function refToken(uuid: string, identifier: string): string {
  return `{{l2g:ref:${uuid}:${identifier}}}`;
}
/** `{{l2g:url:<uuid>:<fallback url>}}` → GitHub issue URL, or the Linear URL. */
export function urlToken(uuid: string, fallbackUrl: string): string {
  return `{{l2g:url:${uuid}:${encodeURIComponent(fallbackUrl)}}}`;
}

// A fresh RegExp per use: a shared global regex carries lastIndex between
// calls, which once made tokenTargets() silently miss tokens.
const TOKEN_SRC = String.raw`\{\{l2g:(ref|url):([0-9a-f-]{36}):([^}]*)\}\}`;
const tokenRe = () => new RegExp(TOKEN_SRC, "g");

export function hasTokens(template: string): boolean {
  return new RegExp(TOKEN_SRC).test(template);
}

export function tokenTargets(template: string): string[] {
  return [...template.matchAll(tokenRe())].map((m) => m[2]!);
}

/** `ref` is how to write the issue from where the template is rendered: "#12" or "owner/repo#12". */
export interface RefLookup {
  (linearUuid: string): { ref: string; htmlUrl: string } | undefined;
}

export function renderTemplate(template: string, lookup: RefLookup): string {
  return template.replace(tokenRe(), (_all, kind: string, uuid: string, extra: string) => {
    const hit = lookup(uuid);
    if (kind === "ref") return hit ? hit.ref : extra;
    return hit ? hit.htmlUrl : decodeURIComponent(extra);
  });
}

// ── Body transforms ──────────────────────────────────────────────────────────

export interface TransformContext {
  /** identifier ("ENG-1") → { uuid, url } for every issue in the snapshot. */
  issuesByIdentifier: Map<string, { uuid: string; url: string }>;
  /** Linear team keys, for spotting bare identifiers. */
  teamKeys: Set<string>;
  /** uploads.linear.app URL → new URL (missing = leave as is). */
  uploadUrls: Map<string, string>;
  /** Linear displayName → rendered mention ("Alice" or "@alice-gh"). */
  mentions: Map<string, string>;
}

export const UPLOAD_URL_RE = /https:\/\/uploads\.linear\.app\/[^\s)"'<>\]]+/g;

export function findUploadUrls(markdown: string | null | undefined): string[] {
  return markdown ? [...new Set(markdown.match(UPLOAD_URL_RE) ?? [])] : [];
}

/**
 * Split markdown into code (fenced blocks, inline spans) and prose so
 * transforms never touch code. Upload URLs are rewritten everywhere, since
 * images inside code are still links people want to resolve.
 */
function mapProse(md: string, fn: (prose: string) => string): string {
  const CODE_RE = /(```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)|`[^`\n]+`)/g;
  let out = "";
  let last = 0;
  for (const m of md.matchAll(CODE_RE)) {
    out += fn(md.slice(last, m.index)) + m[0];
    last = m.index! + m[0].length;
  }
  return out + fn(md.slice(last));
}

const LINEAR_ISSUE_URL_RE =
  /https:\/\/linear\.app\/[\w-]+\/issue\/([A-Z][A-Z0-9_]*-\d+)(?:\/[\w%-]*)?(?:#[\w-]+)?/g;

export function transformMarkdown(md: string, ctx: TransformContext): string {
  const names = [...ctx.mentions.keys()].sort((a, b) => b.length - a.length);
  // Not glued to a preceding word/@, and not continued by a word character, a
  // hyphen, or ".word" (so "@ann." at the end of a sentence still matches).
  const mentionRe = names.length ? new RegExp(`(?<![\\w@])@(${names.map(escapeRe).join("|")})(?![\\w-]|\\.\\w)`, "g") : null;
  let out = md.replace(UPLOAD_URL_RE, (url) => ctx.uploadUrls.get(url) ?? url);

  out = mapProse(out, (prose) => {
    // 1. Linear issue URLs → url tokens. Done first so step 2 can't see the
    //    identifier inside the URL.
    const urls: string[] = [];
    prose = prose.replace(LINEAR_ISSUE_URL_RE, (url, ident: string) => {
      const hit = ctx.issuesByIdentifier.get(ident);
      if (!hit) return url;
      urls.push(urlToken(hit.uuid, url));
      return `\u0000${urls.length - 1}\u0000`;
    });

    // 2. Bare identifiers (ENG-123) → ref tokens. Not when glued to a word,
    //    path or another identifier.
    prose = prose.replace(/(?<![\w/#-])([A-Z][A-Z0-9_]*)-(\d+)(?![\w-])/g, (all, key: string) => {
      if (!ctx.teamKeys.has(key)) return all;
      const hit = ctx.issuesByIdentifier.get(all);
      return hit ? refToken(hit.uuid, all) : all;
    });

    // 3. Mentions, in one pass: a pass per name could re-match inside an
    //    @login inserted by an earlier pass. Longest names first so "ann.b"
    //    wins over "ann"; a function replacer so "$&" in a name stays literal.
    if (mentionRe) prose = prose.replace(mentionRe, (_all, name: string) => ctx.mentions.get(name)!);

    return prose.replace(/\u0000(\d+)\u0000/g, (_a, i: string) => urls[Number(i)]!);
  });
  return out;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Is `text` still exactly what we wrote from `template`, with each reference
 * in either its unresolved (ENG-1 / Linear URL) or resolved (#12,
 * owner/repo#12, GitHub URL) form? If not, someone edited it on GitHub and the
 * cross-reference pass must leave it alone.
 */
export function matchesTemplate(template: string, text: string): boolean {
  const norm = (s: string) => s.replace(/\r\n/g, "\n").trimEnd();
  const t = norm(template);
  let pattern = "";
  let last = 0;
  for (const m of t.matchAll(tokenRe())) {
    pattern += escapeRe(t.slice(last, m.index));
    const [, kind, , extra] = m;
    pattern +=
      kind === "ref"
        ? `(?:${escapeRe(extra!)}|#\\d+|[\\w.-]+/[\\w.-]+#\\d+)`
        : `(?:${escapeRe(decodeURIComponent(extra!))}|https://github\\.com/[\\w.-]+/[\\w.-]+/issues/\\d+)`;
    last = m.index! + m[0].length;
  }
  pattern += escapeRe(t.slice(last));
  return new RegExp(`^${pattern}$`).test(norm(text));
}

/** Bodies GitHub returns may differ in line endings / trailing space. */
export function sameBody(a: string | null | undefined, b: string | null | undefined): boolean {
  const norm = (s: string | null | undefined) => (s ?? "").replace(/\r\n/g, "\n").trimEnd();
  return norm(a) === norm(b);
}

/** GitHub rejects bodies over 65,536 characters. */
export const MAX_BODY = 65_536;
