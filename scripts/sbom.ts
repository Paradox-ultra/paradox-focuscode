/**
 * Generate a minimal CycloneDX 1.5 SBOM for production dependencies from the installed packages.
 * Usage: bun run scripts/sbom.ts [output.json]
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));

interface Component {
  type: "library";
  name: string;
  version: string;
  purl: string;
  licenses: Array<{ license: { id?: string; name?: string } }>;
}

const seen = new Map<string, Component>();
function visit(name: string): void {
  if (seen.has(name)) return;
  const meta = JSON.parse(readFileSync(join(root, "node_modules", name, "package.json"), "utf8"));
  const license = typeof meta.license === "string" ? meta.license : "NOASSERTION";
  seen.set(name, {
    type: "library",
    name,
    version: meta.version,
    purl: `pkg:npm/${name.replace("@", "%40")}@${meta.version}`,
    licenses: [{ license: /^[A-Za-z0-9.-]+$/.test(license) ? { id: license } : { name: license } }],
  });
  for (const dep of Object.keys(meta.dependencies ?? {})) visit(dep);
}
for (const dep of Object.keys(pkg.dependencies ?? {})) visit(dep);

const bunVersion = typeof Bun !== "undefined" ? Bun.version : "unknown";
const sbom = {
  bomFormat: "CycloneDX",
  specVersion: "1.5",
  version: 1,
  metadata: {
    timestamp: new Date().toISOString(),
    component: {
      type: "application",
      name: pkg.name,
      version: pkg.version,
      licenses: [{ license: { id: pkg.license } }],
    },
  },
  components: [
    ...seen.values(),
    {
      type: "framework",
      name: "bun",
      version: bunVersion,
      purl: `pkg:github/oven-sh/bun@bun-v${bunVersion}`,
      description:
        "Embedded runtime in the compiled executable (MIT; includes JavaScriptCore under LGPL-2.0)",
      licenses: [{ license: { id: "MIT" } }],
    },
  ],
};

const out = process.argv[2] ?? join(root, "sbom.cdx.json");
writeFileSync(out, `${JSON.stringify(sbom, null, 2)}\n`);
console.log(`SBOM written to ${out} (${sbom.components.length} components)`);
