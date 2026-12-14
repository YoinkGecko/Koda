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
    { kind: "final", message: "I found report.pdf", tool: "none" },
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
    ["none", "list_files"]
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

test("recovers from a guessed missing file path by listing its parent folder", async () => {
  const calls = [];
  const prompts = [];
  const responses = [
    { kind: "tool", message: "", tool: "delete_path", path: "S.S/movies image" },
    { kind: "tool", message: "", tool: "list_files", path: "S.S", recursive: false },
    { kind: "final", message: "I found the folder contents. Which image do you mean?", tool: "none" },
  ];
  const agent = createMachineAccessAgent({
    tools: {
      definitions: [
        { name: "delete_path", parameters: { path: "path" } },
        { name: "list_files", parameters: { path: "path", recursive: "boolean" } },
      ],
      execute: async (name, args) => {
        calls.push({ name, args });
        if (name === "delete_path") {
          throw Object.assign(new Error("not found"), { code: "ENOENT" });
        }
        return { ok: true, result: { results: [{ path: "S.S/movies-poster.jpg" }] } };
      },
    },
    model: "test-model",
    generateContent: async (request) => {
      prompts.push(request);
      return { text: JSON.stringify(responses.shift()) };
    },
  });

  const answer = await agent.run({ message: "Open S.S and delete the movies image" });

  assert.match(answer, /Which image/);
  assert.deepEqual(calls, [
    { name: "delete_path", args: { path: "S.S/movies image" } },
    { name: "list_files", args: { path: "S.S", recursive: false } },
  ]);
  assert.match(prompts[1].contents, /Tool error 1: The requested Desktop path does not exist/);
  assert.match(prompts[2].contents, /S\.S\/movies-poster\.jpg/);
});

test("returns private browser results without sending them to Gemini", async () => {
  let generationCalls = 0;
  const privateMail = "Private email body";
  const agent = createMachineAccessAgent({
    tools: {
      definitions: [{ name: "browser_read_recent_mail" }],
      execute: async () => ({
        ok: true,
        privateOutput: true,
        message: privateMail,
      }),
    },
    model: "test-model",
    generateContent: async () => {
      generationCalls++;
      return {
        text: JSON.stringify({
          kind: "tool",
          message: "",
          tool: "browser_read_recent_mail",
        }),
      };
    },
  });

  const result = await agent.run({ message: "Show my latest mail" });

  assert.deepEqual(result, {
    message: privateMail,
    excludeFromGemini: true,
  });
  assert.equal(generationCalls, 1);
});

test("closes the saved browser session when the agent task finishes", async () => {
  let closed = 0;
  const agent = createMachineAccessAgent({
    tools: {
      definitions: [],
      execute: async () => assert.fail("no tool should be executed"),
      close: async () => {
        closed++;
      },
    },
    model: "test-model",
    generateContent: async () => ({
      text: JSON.stringify({
        kind: "final",
        message: "Done.",
        tool: "none",
      }),
    }),
  });

  assert.equal(await agent.run({ message: "Hello" }), "Done.");
  assert.equal(closed, 1);
});

test("preserves labeled draft fields when Gemini omits them from the tool arguments", async () => {
  let captured;
  const responses = [
    { kind: "tool", message: "", tool: "browser_create_draft" },
    { kind: "final", message: "Draft saved.", tool: "none" },
  ];
  const agent = createMachineAccessAgent({
    tools: {
      definitions: [{ name: "browser_create_draft" }],
      execute: async (_name, args) => {
        captured = args;
        return { ok: true, result: { draftSaved: true, sent: false } };
      },
    },
    model: "test-model",
    generateContent: async () => ({ text: JSON.stringify(responses.shift()) }),
  });

  await agent.run({
    message:
      'write a draft to "kashAnjul@gmail.com"\nsubject: test1\nbody: this is the test body',
  });

  assert.deepEqual(captured, {
    to: "kashAnjul@gmail.com",
    subject: "test1",
    body: "this is the test body",
  });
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
