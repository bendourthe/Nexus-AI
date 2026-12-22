# cli.mjs

Historical v2.17 test driver for review only. This source belongs to the retired browser debugging harness. Use the installed Studio QA runbook for current testing.

Original file at commit `1bf89bc22201e26018e17ee3b9fa1d6e65a21b0e` was `docs/releases/v2/v2.17/development/evidence/t118/desktop/cli.mjs`.

SHA-256 of the 964 source bytes is `000c7edc35c7c8442c1c88e6cd6e74ad262d0c6f855aee457427f218d229ebf6`.

````javascript
// Ad-hoc CDP actions. Usage: node cli.mjs <port> eval <expr> | shot <file> | ipc <method> <paramsJson> | click <selector> | text <buttonText> [within]
import { readFileSync } from "node:fs";
import { connect } from "./cdp.mjs";

// An argument starting with @ is read from that file (PowerShell 5.1 strips inner double quotes).
const arg = (v) => (typeof v === "string" && v.startsWith("@") ? readFileSync(v.slice(1), "utf8") : v);
const [port, cmd, rawA, rawB] = process.argv.slice(2);
const a = arg(rawA);
const b = arg(rawB);
const cdp = await connect(Number(port));
let out;
if (cmd === "eval") out = await cdp.evaluate(a);
else if (cmd === "shot") out = await cdp.screenshot(a);
else if (cmd === "ipc") out = await cdp.ipc(a, JSON.parse(b || "{}"));
else if (cmd === "click") out = await cdp.click(a);
else if (cmd === "text") out = await cdp.clickText(a, b || "body");
cdp.close();
console.log(typeof out === "string" ? out : JSON.stringify(out, null, 1));
````
