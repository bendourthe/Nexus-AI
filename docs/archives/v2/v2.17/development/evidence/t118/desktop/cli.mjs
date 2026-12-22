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
