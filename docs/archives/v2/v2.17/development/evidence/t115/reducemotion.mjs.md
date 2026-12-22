# reducemotion.mjs

Historical v2.17 test driver for review only. This source belongs to the retired browser debugging harness. Use the installed Studio QA runbook for current testing.

Original file at commit `1bf89bc22201e26018e17ee3b9fa1d6e65a21b0e` was `docs/releases/v2/v2.17/development/evidence/t115/reducemotion.mjs`.

SHA-256 of the 564 source bytes is `b2f933a6689aa9417e7d25358febc58e56bcba0337bfd55cfa1705ccadd71fb6`.

````javascript
﻿import { connect } from "../t118/desktop/cdp.mjs";
const [port, mode] = process.argv.slice(2);
const cdp = await connect(Number(port));
await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: mode === "reduce" ? "reduce" : "" }] });
console.log("prefers-reduced-motion=" + await cdp.evaluate("matchMedia('(prefers-reduced-motion: reduce)').matches"));
// Keep the session open so the emulation stays applied while CPU is sampled.
await new Promise((r) => setTimeout(r, Number(process.argv[4] ?? 15000)));
cdp.close();
````
