// Lists PowerSync's own packages in its service's image, for powersync-image.json (decision 0202). From the repository's root:
//   docker run --rm -i --entrypoint node <image> --input-type=module - < tools/advisories/src/image-packages.mjs > tools/advisories/src/powersync-image.json
import { globSync, readFileSync } from "node:fs";

const packages = new Map();
for (const file of globSync("/app/**/package.json")) {
  const { name, version } = JSON.parse(readFileSync(file, "utf8"));
  if (!/^@(powersync|journeyapps)\//.test(name ?? "") || version === undefined) continue;
  packages.set(name, [...new Set([...(packages.get(name) ?? []), version])].sort());
}
const sorted = Object.fromEntries([...packages].sort(([a], [b]) => (a < b ? -1 : 1)));
console.log(JSON.stringify({ image: sorted["@powersync/service-image"]?.[0], packages: sorted }, null, 2));
