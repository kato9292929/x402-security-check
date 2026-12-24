import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";

// The static-check examples for items 1 and 14 (tests/fixtures/check). The check itself is the skill (prose),
// so these tests only make sure the examples and the SKILL.md items they exercise are in place.
const dir = new URL("./fixtures/check/", import.meta.url);
const skill = readFileSync(new URL("../skills/x402-security-check/SKILL.md", import.meta.url), "utf8");
const readme = readFileSync(new URL("README.md", dir), "utf8");

describe("static-check examples", () => {
  const files = readdirSync(dir).filter((f) => /^item\d+-.*\.ts$/.test(f)).sort();

  it("has one flagged example and the expected not-flagged examples per item", () => {
    expect(files).toEqual([
      "item1-flagged-settle-first.ts",
      "item1-ok-validate-before-402.ts",
      "item14-flagged.ts",
      "item14-ok-payer-match.ts",
      "item14-ok-self-only.ts",
      "item14-ok-separate-auth.ts",
    ]);
  });

  it("each example is listed in the README with its item and expected verdict", () => {
    for (const f of files) {
      const row = readme.split("\n").find((l) => l.includes(`\`${f}\``));
      expect(row, f).toBeTruthy();
      expect(row).toContain(`| ${/^item(\d+)/.exec(f)![1]} |`);
      expect(row).toMatch(f.includes("-flagged") ? /\| 指摘される/ : /\| 指摘されない/);
    }
  });

  it("SKILL.md has item 14 under F, and the settle-before-handler checks for item 1", () => {
    expect(skill).toMatch(/### F\. 決済した人と操作の対象\n\n14\. \*\*決済とアカウントの結び付け\*\*（―）/);
    expect(skill).toContain("settle がハンドラより先に動く経路では、入力の検証がその settle より前");
    expect(skill).toContain("自前の middleware や、SDK を通さない支払い方法");
    expect(skill).toMatch(/on 14 items/);
  });
});
