import { describe, expect, it } from "vitest";
import { execSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";

interface PackedFile {
  path: string;
}

interface PackResult {
  files: PackedFile[];
}

// lib/ is not committed. `npm pack` runs the prepack build, so this proves that a
// fresh clone packs a complete tarball. npm may print the build banner to stdout
// ahead of the JSON.
function packedPaths(): string[] {
  const out = execSync("npm pack --dry-run --json", {
    cwd: process.cwd(),
    encoding: "utf8",
  });
  // npm 11 and older print an array of packages. npm 12 prints an object keyed
  // by package name, and the release workflow installs the newest npm. Build
  // output can come first.
  const result = JSON.parse(out.slice(out.search(/^[[{]/m))) as PackResult[] | Record<string, PackResult>;
  const [packed] = Object.values(result);
  if (!packed) throw new Error(`npm pack described no package: ${out}`);
  return packed.files.map((f) => f.path);
}

function expectedLibFiles(): string[] {
  return readdirSync("src", { recursive: true, encoding: "utf8" })
    .filter((f) => f.endsWith(".ts"))
    .map((f) => f.replace(/\\/g, "/").replace(/\.ts$/, ""))
    .flatMap((f) => [`lib/${f}.js`, `lib/${f}.d.ts`, `lib/${f}.js.map`]);
}

describe("npm package contents", () => {
  it("carries the @dashclaw/mcp-server v2 identity", () => {
    const pkg = JSON.parse(readFileSync("package.json", "utf8")) as {
      name: string;
      license: string;
      bin: Record<string, string>;
    };

    expect(pkg.name).toBe("@dashclaw/mcp-server");
    expect(pkg.license).toBe("Apache-2.0");
    expect(pkg.bin).toEqual({ "dashclaw-mcp": "bin/dashclaw-mcp.js" });
  });

  it("checks route drift and builds before running tests in the shared verify gate", () => {
    const pkg = JSON.parse(readFileSync("package.json", "utf8")) as {
      scripts: Record<string, string>;
    };

    expect(pkg.scripts.verify).toBe("npm run test -- test/route-drift.test.ts && npm run typecheck && npm run build && npm test && npm audit");
  });

  it("includes NOTICE, LICENSE, the entry bin, and the every compiled source file", () => {
    expect(packedPaths()).toEqual(
      expect.arrayContaining([
        "NOTICE",
        "LICENSE",
        "README.md",
        "bin/dashclaw-mcp.js",
        ...expectedLibFiles(),
      ]),
    );
  }, 60_000);

  it("keeps README install and runtime env docs present", () => {
    const readme = readFileSync("README.md", "utf8");

    expect(readme).toContain("@dashclaw/mcp-server");
    expect(readme).toContain("DASHCLAW_URL");
    expect(readme).toContain("DASHCLAW_API_KEY");
  });
});
