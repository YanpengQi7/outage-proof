// Ends with an error unless package.json holds the version asked for, and npm does not have it yet.
import { readFileSync } from "node:fs";

const wanted = process.argv[2], { name, version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const stop = message => { console.log(`::error::${message}`); process.exit(1); };
if (wanted !== version) stop(`package.json has version ${version}, not the version asked for.`);
const response = await fetch(`${process.env.REGISTRY ?? "https://registry.npmjs.org"}/${name}`);
// Any other answer leaves it open whether the version exists.
if (!response.ok) stop(`npm answered ${response.status}, so its versions are not known.`);
if ((await response.json()).versions[version]) stop(`${name} ${version} is already on npm. Raise the version in package.json first.`);
console.log(`${name} ${version} is new on npm.`);
