import { connect } from "../t118/desktop/cdp.mjs";
const [port, mode] = process.argv.slice(2);
const cdp = await connect(Number(port));
await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: mode === "reduce" ? "reduce" : "" }] });
console.log("prefers-reduced-motion=" + await cdp.evaluate("matchMedia('(prefers-reduced-motion: reduce)').matches"));
// Keep the session open so the emulation stays applied while CPU is sampled.
await new Promise((r) => setTimeout(r, Number(process.argv[4] ?? 15000)));
cdp.close();
