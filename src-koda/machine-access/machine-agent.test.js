import assert from "node:assert/strict";
import test from "node:test";
import { createMachineAccessAgent } from "./machine-agent.js";

test("uses registered JSON tools and passes tool results into the next planning step", async () => {
  const calls = [];
  const tools = {
    definitions: [
      { name: "list_files", description: "List names", parameters: { path: "path" } },
    ],
    execute: async (name, args) => {
      calls.push({ name, args });
      return { ok: true, result: { results: [{ path: "report.pdf" }] } };
    },
  };
  const responses = [
    { kind: "tool", message: "", tool: "list_files", path: "", recursive: true },
    { kind: "final", message: "I found report.pdf", tool: "" },
  ];
  const prompts = [];
  const agent = createMachineAccessAgent({
    tools,
    model: "test-model",
    generateContent: async (request) => {
      prompts.push(request);
      return { text: JSON.stringify(responses.shift()) };
    },
  });

  const answer = await agent.run({ message: "Find the report" });

  assert.equal(answer, "I found report.pdf");
  assert.match(prompts[0].contents, /Apple Silicon Mac with an M3 chip running macOS/);
  assert.deepEqual(calls, [
    { name: "list_files", args: { path: "", recursive: true } },
  ]);
  assert.match(prompts[1].contents, /"path":"report\.pdf"/);
  assert.deepEqual(
    prompts[0].config.responseSchema.properties.tool.enum,
    ["", "list_files"]
  );
});

test("never executes an unregistered tool request", async () => {
  let executions = 0;
  const agent = createMachineAccessAgent({
    tools: {
      definitions: [{ name: "list_files" }],
      execute: async () => {
        executions++;
      },
    },
    model: "test-model",
    generateContent: async () => ({
      text: JSON.stringify({ kind: "tool", message: "", tool: "run_anything" }),
    }),
  });

  await assert.rejects(
    agent.run({ message: "run something" }),
    /unregistered machine-access tool/
  );
  assert.equal(executions, 0);
});

test("stops after denied approvals and does not ask Gemini for another action", async () => {
  let calls = 0;
  const agent = createMachineAccessAgent({
    tools: {
      definitions: [{ name: "move_path" }],
      execute: async () => ({ denied: true, decision: "denied", message: "move_path was not performed." }),
    },
    model: "test-model",
    generateContent: async () => {
      calls++;
      return {
        text: JSON.stringify({
          kind: "tool",
          message: "",
          tool: "move_path",
          from: "old.txt",
          to: "new.txt",
        }),
      };
    },
  });

  const answer = await agent.run({ message: "Move old file" });
  assert.match(answer, /Approval denied/);
  assert.equal(calls, 1);
});
