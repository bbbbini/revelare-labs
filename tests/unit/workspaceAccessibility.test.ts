import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const css = fs.readFileSync(
  path.join(process.cwd(), "src/app/workspace.css"),
  "utf8",
);

const collectTsxFiles = (directory: string): string[] =>
  fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) return collectTsxFiles(entryPath);
    return entry.isFile() && entry.name.endsWith(".tsx") ? [entryPath] : [];
  });

const uiSources = [
  "src/features/office/screens/OfficeScreen.tsx",
  "src/features/agents/components/GatewayConnectScreen.tsx",
  ...[
    "src/features/research-lab",
    "src/features/onboarding/components",
  ].flatMap((directory) =>
    collectTsxFiles(path.join(process.cwd(), directory)),
  ),
].map((file) =>
  fs.readFileSync(
    path.isAbsolute(file) ? file : path.join(process.cwd(), file),
    "utf8",
  ),
);

const removeDeclarationBlock = (source: string, selector: string): string => {
  const selectorStart = source.indexOf(selector);
  const openBrace = source.indexOf("{", selectorStart);
  if (selectorStart < 0 || openBrace < 0) {
    throw new Error(`Missing declaration block: ${selector}`);
  }

  let depth = 0;
  for (let index = openBrace; index < source.length; index += 1) {
    if (source[index] === "{") depth += 1;
    if (source[index] === "}") depth -= 1;
    if (depth === 0) {
      return source.slice(0, selectorStart) + source.slice(index + 1);
    }
  }
  throw new Error(`Unclosed declaration block: ${selector}`);
};

const readToken = (name: string): string => {
  const match = css.match(new RegExp(`--${name}:\\s*(#[0-9a-fA-F]{6})`));
  if (!match) throw new Error(`Missing color token: ${name}`);
  return match[1];
};

const luminance = (hex: string): number => {
  const channels = hex
    .slice(1)
    .match(/.{2}/g)!
    .map((value) => Number.parseInt(value, 16) / 255)
    .map((value) =>
      value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4,
    );
  return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
};

const contrast = (foreground: string, background: string): number => {
  const lighter = Math.max(luminance(foreground), luminance(background));
  const darker = Math.min(luminance(foreground), luminance(background));
  return (lighter + 0.05) / (darker + 0.05);
};

describe("workspace accessibility tokens", () => {
  it("keeps small semantic text at WCAG AA contrast", () => {
    const chrome = readToken("workspace-chrome");
    const panel = readToken("workspace-panel");
    const panelMuted = readToken("workspace-panel-muted");
    const accent = readToken("workspace-accent");
    const subtle = readToken("workspace-text-subtle");
    const muted = readToken("workspace-text-muted");
    const accentText = readToken("workspace-accent-text");

    for (const background of [chrome, panel, panelMuted, accent]) {
      expect(contrast(subtle, background)).toBeGreaterThanOrEqual(4.5);
    }
    expect(contrast(muted, accent)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(accentText, accent)).toBeGreaterThanOrEqual(4.5);
  });

  it("keeps form boundaries at non-text contrast", () => {
    const controlBorder = readToken("workspace-control-border");
    for (const background of [
      readToken("workspace-panel"),
      readToken("workspace-panel-muted"),
      readToken("workspace-accent"),
    ]) {
      expect(contrast(controlBorder, background)).toBeGreaterThanOrEqual(3);
    }
    expect(css).toContain("border-color: var(--workspace-control-border)");
  });

  it("keeps workspace metadata at a readable minimum size", () => {
    expect(css).not.toMatch(/font-size:\s*(?:8|9|10|11)px/);
  });

  it("uses semantic color tokens outside the token declaration block", () => {
    const stylesOutsideTokens = removeDeclarationBlock(
      css,
      ".research-workspace",
    );
    expect(stylesOutsideTokens).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(css).not.toMatch(/\brgba?\(/);
  });

  it("keeps outer workspace TSX free of raw colors and sub-12px arbitrary text", () => {
    for (const source of uiSources) {
      expect(source).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
      expect(source).not.toMatch(/text-\[(?:8|9|10|11)px\]/);
      expect(source).not.toMatch(
        /\b(?:text|bg|border)-(?:(?:red|amber|cyan|slate|rose|emerald|violet|fuchsia)-|(?:white|black)(?:\/|\b))/,
      );
    }
  });
});
