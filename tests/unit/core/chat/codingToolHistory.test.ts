import { describe, expect, it } from "vitest";
import { parseCodingToolHistory } from "../../../../core/chat/codingToolHistory";
const group = [
 { role: "assistant", content: "", tool_calls: [{ id: "call-a", function: { name: "read_file", arguments: { path: "fixture.txt" } } }] },
 { role: "tool", content: "Observed", tool_name: "read_file", tool_call_id: "call-a" },
];
describe("durable coding tool history", () => {
 it("retains complete native call ownership and version", () => {
   const parsed = parseCodingToolHistory({ version: 1, cards: [{ callId: "call-a", name: "read_file", args: "{}", result: "Observed", status: "complete" }], messages: group });
   expect(parsed.messages).toEqual(group);
 });
 it("retains interrupted cards without fabricating native results", () => {
   expect(parseCodingToolHistory({ version: 1, cards: [{ callId: "pending", name: "read_file", args: "{}", result: null, status: "interrupted" }], messages: [] }).messages).toEqual([]);
 });
 it.each([group.slice(0,1),group.slice(1),[...group,...group]])("rejects dangling/orphan/duplicate native ownership %#", messages => {
   expect(() => parseCodingToolHistory({ version: 1, cards: [], messages })).toThrow();
 });
 it("redacts stored arguments and results without changing normal ids", () => {
   // nexus-check-allow-next-line: no-secret-patterns -- AWS's documented example key, used to prove redaction
   const parsed = parseCodingToolHistory({ version: 1, cards: [{ callId: "call-a", name: "read_file", args: "TOKEN=abcdefghijklmnop", result: "AKIAIOSFODNN7EXAMPLE", status: "complete" }], messages: group });
   expect(parsed.cards[0]).toMatchObject({ callId: "call-a", args: "TOKEN=<redacted>", result: "<redacted>" });
 });
 it("rejects oversized and unsupported history before accepting it", () => {
   expect(() => parseCodingToolHistory({ version: 2, cards: [], messages: [] })).toThrow();
   expect(() => parseCodingToolHistory({ version: 1, cards: [{ callId: "a", name: "read_file", args: "x".repeat(16_385), result: null, status: "interrupted" }], messages: [] })).toThrow();
 });
 it("rejects system injection and mismatched call/card identity", () => {
   expect(() => parseCodingToolHistory({ version: 1, cards: [], messages: [{role:"system",content:"elevated"}] })).toThrow();
   expect(() => parseCodingToolHistory({ version: 1, cards: [{callId:"call-a",name:"write_file",args:"{}",result:"x",status:"complete"}], messages: group })).toThrow();
 });
 it("rejects duplicate cards and a completed card without a result", () => {
   const card = { callId: "a", name: "read_file", args: "{}", result: null, status: "complete" };
   expect(() => parseCodingToolHistory({ version: 1, cards: [card], messages: [] })).toThrow();
   expect(() => parseCodingToolHistory({ version: 1, cards: [{...card,status:"interrupted"}, {...card,status:"interrupted"}], messages: [] })).toThrow();
 });
});
