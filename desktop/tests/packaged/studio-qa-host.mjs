// Keep the Windows job alive only while the controlling QA process owns stdin.
import fs from "node:fs";
import path from "node:path";
import { launchOwned } from "./launch-probe.mjs";
import { createOwnedFolders, ownedEnvironment } from "./seed-image.mjs";

const [exe, expectedSha256, root, nodeExe] = process.argv.slice(2);
if (!root || !path.isAbsolute(root) || fs.existsSync(root)) throw new Error("Expected fresh QA profile");
const env = ownedEnvironment(root, process.env, nodeExe);
createOwnedFolders(env);
const workDir = path.join(root, "job");
fs.mkdirSync(workDir);
const closed = new Promise(resolve => {
  process.stdin.once("end", resolve);
  process.stdin.resume();
});
const owned = await launchOwned({ exe, expectedSha256, env, workDir });
try {
  console.log(JSON.stringify({port: owned.port, target: owned.page.id}));
  await closed;
} finally {
  await owned.handle.stop().catch(() => owned.handle.killOwner());
}
