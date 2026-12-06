import { describe, expect, it } from "vitest";
import { marker, parseMarker, renderTemplate, transformMarkdown, type TransformContext } from "../src/plan/markdown";

const A = "00000000-0000-4000-8000-00000000000a";
const ctx: TransformContext = {
  issuesByIdentifier: new Map([["ENG-1", { uuid: A, url: "https://linear.app/acme/issue/ENG-1/x" }]]),
  teamKeys: new Set(["ENG"]),
  uploadUrls: new Map([["https://uploads.linear.app/x/y/a.png", "https://github.com/acme/app-attachments/blob/HEAD/h/a.png?raw=true"]]),
  mentions: new Map([["ann", "Ann Lee"], ["ann.b", "Ann B"]]),
};
const lookup = (u: string) => (u === A ? { ref: "#42", htmlUrl: "https://github.com/acme/app/issues/42" } : undefined);

describe("markdown", () => {
  it("round-trips markers", () => {
    expect(parseMarker(`body\n\n${marker(A)}`)).toBe(A);
    expect(parseMarker("no marker")).toBeNull();
  });

  it("rewrites bare identifiers, Linear URLs, uploads and mentions", () => {
    const t = transformMarkdown("See ENG-1 and [it](https://linear.app/acme/issue/ENG-1/x). ![](https://uploads.linear.app/x/y/a.png) @ann @ann.b", ctx);
    expect(renderTemplate(t, lookup)).toBe("See #42 and [it](https://github.com/acme/app/issues/42). ![](https://github.com/acme/app-attachments/blob/HEAD/h/a.png?raw=true) Ann Lee Ann B");
    expect(renderTemplate(t, () => undefined)).toBe("See ENG-1 and [it](https://linear.app/acme/issue/ENG-1/x). ![](https://github.com/acme/app-attachments/blob/HEAD/h/a.png?raw=true) Ann Lee Ann B");
  });

  it("leaves code, unknown teams, and glued identifiers alone", () => {
    const md = "`ENG-1` and\n```\nENG-1\n```\nFOO-1 xENG-1 ENG-1x path/ENG-1 ENG-99";
    expect(transformMarkdown(md, ctx)).toBe(md);
  });
});

describe("token helpers", () => {
  it("are stateless across calls (regression: shared global regex lastIndex)", async () => {
    const { hasTokens, tokenTargets, refToken } = await import("../src/plan/markdown");
    const t = `x ${refToken(A, "ENG-1")} y`;
    for (let i = 0; i < 3; i++) {
      expect(hasTokens(t)).toBe(true);
      expect(tokenTargets(t)).toEqual([A]);
    }
  });
});

describe("mentions", () => {
  it("rewrites each mention once, so a login inserted earlier can't be re-matched", async () => {
    const { transformMarkdown } = await import("../src/plan/markdown");
    const mentions = new Map([
      ["robert", "@bob"],
      ["bob", "@bjones"],
      ["johnsmith", "@john-smith"],
      ["john", "@jdoe"],
      ["dollar$&", "Dollar $& Sign"],
    ]);
    const out = transformMarkdown("cc @robert and @johnsmith, @john. @dollar$&", { ...ctx, mentions });
    expect(out).toBe("cc @bob and @john-smith, @jdoe. Dollar $& Sign");
  });
});
