// Opt-in contract test against a real V2 executable. A local model fixture keeps
// tools, session reuse and cancellation deterministic, with no provider credentials.
import { test } from "node:test"
import assert from "node:assert/strict"
import { createServer } from "node:http"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { OpencodeWorker } from "../src/worker/opencode.js"
import { AgentInterrupted, type WorkerProgress } from "../src/worker/index.js"
import type { AgentSpec } from "../src/dsl/types.js"

const bin = process.env.OPENCODE_V2_TEST_BIN

test("real V2: stdin, native tool events, variant, extraction, parallel calls and cancellation", { skip: !bin, timeout: 90_000 }, async () => {
  const directory = mkdtempSync(join(tmpdir(), "omega-v2-live-"))
  const originalEnv = { ...process.env }
  const requests: any[] = []
  let cancelReady!: () => void
  let cancelClosed!: () => void
  const ready = new Promise<void>((resolve) => { cancelReady = resolve })
  const closed = new Promise<void>((resolve) => { cancelClosed = resolve })
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(Buffer.from(chunk))
    const body = JSON.parse(Buffer.concat(chunks).toString())
    requests.push(body)
    const messages = body.messages ?? []
    const lastUser = messages.filter((message: any) => message.role === "user").at(-1)
    const prompt = JSON.stringify(lastUser?.content ?? "")
    res.writeHead(200, { "content-type": "text/event-stream" })
    const send = (delta: unknown, finish: string | null = null) => res.write(`data: ${JSON.stringify({ id: "completion", object: "chat.completion.chunk", model: "fixture", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`)
    if (prompt.includes("OMEGA_NATIVE_CANCEL")) {
      send({ content: "waiting" })
      res.once("close", cancelClosed)
      cancelReady()
      return
    }
    if (prompt.includes("OMEGA_NATIVE_TOOL") && messages.at(-1)?.role !== "tool" && !prompt.includes("JSON Schema")) {
      send({ tool_calls: [{ index: 0, id: "call_native_read", type: "function", function: { name: "read", arguments: JSON.stringify({ path: "proof.txt" }) } }] }, "tool_calls")
    } else {
      send({ content: prompt.includes("JSON Schema") ? '{"answer":42}' : "NATIVE_OK" }, "stop")
    }
    res.write(`data: ${JSON.stringify({ id: "completion", object: "chat.completion.chunk", choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\n`)
    res.end("data: [DONE]\n\n")
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const port = (server.address() as { port: number }).port
  try {
    for (const key of Object.keys(process.env)) if (/^(OPENCODE_|XDG_|LITELLM_|ANTHROPIC_|OPENAI_)/.test(key)) delete process.env[key]
    Object.assign(process.env, {
      HOME: join(directory, "home"), USERPROFILE: join(directory, "home"),
      XDG_CONFIG_HOME: join(directory, "config"), XDG_DATA_HOME: join(directory, "data"),
      XDG_CACHE_HOME: join(directory, "cache"), XDG_STATE_HOME: join(directory, "state"),
      OPENCODE_DISABLE_PROJECT_CONFIG: "1", OPENCODE_DISABLE_EXTERNAL_SKILLS: "1",
      OPENCODE_DISABLE_FFF: "1",
    })
    mkdirSync(join(directory, "config/opencode"), { recursive: true })
    mkdirSync(join(directory, "home"))
    mkdirSync(join(directory, "project"))
    writeFileSync(join(directory, "project/proof.txt"), "OMEGA_FILE_PROOF")
    writeFileSync(join(directory, "config/opencode/opencode.json"), JSON.stringify({
      update: "disable", snapshots: false, model: "fixture/model",
      providers: { fixture: {
        package: "aisdk:@ai-sdk/openai-compatible", settings: { baseURL: `http://127.0.0.1:${port}/v1`, apiKey: "fixture" },
        models: { model: { name: "Fixture", capabilities: { tools: true, input: ["text"], output: ["text"] }, limit: { context: 200000, output: 10000 }, variants: [{ id: "high", body: { temperature: 0.125 } }] } },
      } },
    }))
    const worker = new OpencodeWorker({ bin, stallTimeoutMs: 20_000 })
    const spec: AgentSpec = { provider: "opencode", model: "fixture/model", effort: "high", cwd: join(directory, "project"), sandbox: "danger-full-access", approval: "never", prompt: "OMEGA_NATIVE_TOOL: read proof.txt and return NATIVE_OK" }
    const events: WorkerProgress[] = []
    const context = { signal: new AbortController().signal, onProgress: (event: WorkerProgress) => events.push(event) }
    const parallel = await Promise.all(["first", "second"].map((label) => worker.runAgent({ ...spec, prompt: `OMEGA_NATIVE_PARALLEL ${label}` }, context)))
    assert.ok(parallel.every((value) => value.text === "NATIVE_OK"))
    const result = await worker.runAgent({ ...spec, schema: { type: "object", properties: { answer: { type: "number" } }, required: ["answer"] } }, context)
    assert.deepEqual(result.structured, { answer: 42 })
    assert.equal(result.usage.inputTokens, 30, "all three model requests must count, without earlier parallel sessions")
    assert.equal(result.usage.outputTokens, 15, "working and extraction final tokens must count")
    assert.ok(events.some((event) => event.kind === "tool" && event.id === "call_native_read"))
    assert.ok(events.some((event) => event.kind === "tool-result" && event.output?.includes("OMEGA_FILE_PROOF")))
    const extraction = requests.find((body) => JSON.stringify(body.messages?.at(-1)).includes("JSON Schema"))
    assert.ok(extraction, "structured extraction must reach the provider")
    assert.ok(extraction.messages.some((message: any) => message.role === "tool"), "extraction must retain the working session")
    assert.ok(requests.some((body) => body.temperature === 0.125), "V2 must receive the selected variant")
    const ac = new AbortController()
    const pending = worker.runAgent({ ...spec, prompt: "OMEGA_NATIVE_CANCEL" }, { ...context, signal: ac.signal })
    const interrupted = assert.rejects(pending, AgentInterrupted)
    await ready
    ac.abort()
    await interrupted
    await Promise.race([closed, new Promise<never>((_, reject) => { const timer = setTimeout(() => reject(new Error("private server kept the model request alive after cancellation")), 10_000); timer.unref() })])
    await worker.shutdown()
  } finally {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key]
    Object.assign(process.env, originalEnv)
    rmSync(directory, { recursive: true, force: true })
  }
})
