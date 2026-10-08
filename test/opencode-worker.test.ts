import { test } from "node:test"
import assert from "node:assert/strict"
import { EventEmitter } from "node:events"

import { OpencodeWorker, OPENCODE_MIN_VERSION } from "../src/worker/opencode.js"
import { AgentError, AgentInterrupted, type WorkerProgress } from "../src/worker/index.js"
import type { SpawnProcess } from "../src/worker/subprocess-jsonl.js"
import type { AgentSpec, Effort } from "../src/dsl/types.js"

// ---------------------------------------------------------------------------
// Scripted spawn harness: each spawn pops the next script off a queue and
// drives the fake child after the worker has wired its listeners.
// ---------------------------------------------------------------------------

class FakeStdin extends EventEmitter {
  writable = true
  chunks: string[] = []
  ended = false
  write(chunk: string, cb?: (err?: Error | null) => void): boolean {
    this.chunks.push(chunk)
    if (cb) queueMicrotask(() => cb(null))
    return true
  }
  end(): void {
    this.ended = true
  }
}

class FakeProc extends EventEmitter {
  readonly stdout = new EventEmitter() as EventEmitter & { setEncoding(e: string): void }
  readonly stderr = new EventEmitter() as EventEmitter & { setEncoding(e: string): void }
  readonly stdin = new FakeStdin()
  kills: string[] = []
  constructor() {
    super()
    ;(this.stdout as any).setEncoding = () => {}
    ;(this.stderr as any).setEncoding = () => {}
  }
  pushLine(obj: unknown): void {
    this.stdout.emit("data", JSON.stringify(obj) + "\n")
  }
  pushStderr(s: string): void {
    this.stderr.emit("data", s)
  }
  end(code: number | null, signal: string | null = null): void {
    this.emit("exit", code, signal)
    this.emit("close", code, signal)
  }
  kill(signal?: string): boolean {
    this.kills.push(signal ?? "SIGTERM")
    return true
  }
}

interface SpawnCall {
  bin: string
  args: string[]
  cwd?: string
  env?: NodeJS.ProcessEnv
  proc: FakeProc
}

type Script = (p: FakeProc, call: SpawnCall) => void

const versionOk: Script = (p) => {
  p.stdout.emit("data", "1.16.2\n")
  p.end(0)
}

const v1Help = "--format --model --session --thinking --variant --dangerously-skip-permissions"
const v2Help = "--format --model --session --thinking --standalone --auto"
const versionV2: Script = (p) => { p.stdout.emit("data", "opencode v2.0.3\n"); p.end(0) }

function harness(scripts: Script[], help = v1Help, history: unknown[] = []): { worker: OpencodeWorker; spawned: SpawnCall[]; helpCalls: SpawnCall[]; bootCalls: SpawnCall[] } {
  const spawned: SpawnCall[] = []
  const helpCalls: SpawnCall[] = []
  const bootCalls: SpawnCall[] = []
  const queue = [...scripts]
  const spawnProcess: SpawnProcess = (bin, args, opts) => {
    const proc = new FakeProc()
    const call: SpawnCall = { bin, args, cwd: opts.cwd, env: opts.env, proc }
    if (args[0] === "run" && args[1] === "--help") {
      helpCalls.push(call)
      queueMicrotask(() => { proc.stdout.emit("data", help + "\n"); proc.end(0) })
      return proc as any
    }
    if (args[0] === "api") {
      assert.ok(args.at(-1) === "/api/info" || args.at(-1)?.endsWith("/context"), `unexpected API endpoint: ${args.at(-1)}`)
      bootCalls.push(call)
      queueMicrotask(() => { proc.pushLine(args.at(-1)?.endsWith("/context") ? { data: history } : { version: "2.0.3" }); proc.end(0) })
      return proc as any
    }
    spawned.push(call)
    const script = queue.shift()
    assert.ok(script, `unexpected spawn #${spawned.length}: ${bin} ${args.join(" ")}`)
    queueMicrotask(() => script(proc, call))
    return proc as any
  }
  return { worker: new OpencodeWorker({ spawnProcess }), spawned, helpCalls, bootCalls }
}

function ctx(signal?: AbortSignal): { signal: AbortSignal; onProgress: (e: WorkerProgress) => void; events: WorkerProgress[] } {
  const events: WorkerProgress[] = []
  return { signal: signal ?? new AbortController().signal, onProgress: (e) => events.push(e), events }
}

function spec(over: Partial<AgentSpec> = {}): AgentSpec {
  return {
    prompt: "do the thing",
    provider: "opencode",
    cwd: "/tmp/project",
    sandbox: "danger-full-access",
    approval: "never",
    ...over,
  }
}

const happyRun: Script = (p) => {
  p.pushLine({ type: "step_start", timestamp: 1, sessionID: "ses_1", part: {} })
  p.pushLine({ type: "reasoning", timestamp: 2, sessionID: "ses_1", part: { text: "thinking…" } })
  p.pushLine({
    type: "tool_use",
    timestamp: 3,
    sessionID: "ses_1",
    part: { callID: "c1", tool: "bash", state: { status: "completed", input: { command: "ls" }, output: "files" } },
  })
  p.pushLine({ type: "text", timestamp: 4, sessionID: "ses_1", part: { text: "Hello world" } })
  p.pushLine({
    type: "step_finish",
    timestamp: 5,
    sessionID: "ses_1",
    part: { cost: 0.01, tokens: { input: 100, output: 20, reasoning: 5, cache: { read: 10, write: 2 } } },
  })
  p.end(0)
}

for (const code of [0, 1]) test(`V2 accepts persisted recovery after transport failure and exit ${code}`, async () => {
  const recovered = { id: "msg_recovered", type: "assistant", finish: "stop", time: { completed: 20 }, tokens: { input: 11, output: 7 }, cost: 0.02 }
  const h = harness([versionV2, (p) => {
    p.pushLine({ type: "error", timestamp: 10, sessionID: "ses_recovery", error: { type: "provider.transport", message: "WebSocket closed with code 1011" } })
    p.pushLine({ type: "text", sessionID: "ses_recovery", part: { messageID: recovered.id, text: "Recovered result" } })
    p.end(code)
  }], v2Help, [recovered])
  const result = await h.worker.runAgent(spec(), ctx())
  assert.equal(result.text, "Recovered result")
  assert.equal(result.usage.inputTokens, 11)
  assert.equal(result.usage.outputTokens, 7)
  assert.equal(h.spawned.length, 2, "completed work must never be replayed")
})

for (const scenario of ["old", "foreign", "incomplete", "failed", "later-failure", "auth", "earlier-auth", "signal"]) {
  test(`V2 does not accept ${scenario} output as recovered completion`, async () => {
    const recovered = { id: scenario === "foreign" ? "msg_other" : "msg_recovered", type: "assistant", finish: "stop", time: { completed: scenario === "old" ? 5 : 20 }, tokens: { input: 11, output: 7 },
      ...(scenario === "failed" ? { error: { type: "provider.transport" } } : {}),
      ...(scenario === "incomplete" ? { finish: "tool-calls" } : {}),
    }
    const h = harness([versionV2, (p) => {
      if (scenario === "earlier-auth") p.pushLine({ type: "error", timestamp: 5, error: { type: "provider.auth", message: "failed authentication" } })
      p.pushLine({ type: "error", timestamp: 10, sessionID: "ses_recovery", error: { type: scenario === "auth" ? "provider.auth" : "provider.transport", message: "failed" } })
      p.pushLine({ type: "text", sessionID: "ses_recovery", part: { messageID: "msg_recovered", text: "Partial result" } })
      p.end(scenario === "signal" ? null : 1, scenario === "signal" ? "SIGTERM" : null)
    }], v2Help, [recovered, ...(scenario === "later-failure" ? [{ id: "msg_later", type: "assistant", finish: "error", error: { type: "provider.transport" } }] : [])])
    await assert.rejects(h.worker.runAgent(spec(), ctx()), (error: unknown) => error instanceof AgentError && error.code === (scenario === "auth" || scenario === "earlier-auth" ? "provider_auth" : "provider_error"))
  })
}

// ---------------------------------------------------------------------------

test("happy path: argv shape, stdin prompt, event mapping, usage normalization", async () => {
  const h = harness([versionOk, happyRun])
  const c = ctx()
  const result = await h.worker.runAgent(spec({ model: "openrouter/anthropic/claude-sonnet-4.5" }), c)

  assert.equal(h.spawned.length, 2)
  assert.deepEqual(h.spawned[0]!.args, ["--version"])
  assert.deepEqual(h.spawned[1]!.args, [
    "run",
    "--format",
    "json",
    "--thinking",
    "--model",
    "openrouter/anthropic/claude-sonnet-4.5", // nested slashes pass through verbatim
    "--dangerously-skip-permissions",
  ])
  assert.equal(h.spawned[1]!.cwd, "/tmp/project")
  assert.equal(h.spawned[1]!.env?.OPENCODE_DISABLE_AUTOUPDATE, "1")
  assert.equal(h.spawned[1]!.env?.PWD, "/tmp/project")
  assert.deepEqual(h.spawned[1]!.proc.stdin.chunks, ["do the thing"])
  assert.equal(h.spawned[1]!.proc.stdin.ended, true)

  assert.equal(result.text, "Hello world")
  assert.equal(result.status, "completed")
  // input + cache.read + cache.write; output + reasoning
  assert.deepEqual(result.usage, { inputTokens: 112, outputTokens: 25, costUsd: 0.01 })

  const kinds = c.events.map((e) => e.kind)
  assert.deepEqual(kinds, ["reasoning", "tool", "tool-result", "text", "usage"])
  const tool = c.events.find((e) => e.kind === "tool") as Extract<WorkerProgress, { kind: "tool" }>
  assert.equal(tool.name, "bash")
  assert.equal(tool.id, "c1")
  assert.deepEqual(tool.input, { command: "ls" })
})

test("model flag is omitted when spec.model is unset (opencode default resolution)", async () => {
  const h = harness([versionOk, happyRun])
  await h.worker.runAgent(spec(), ctx())
  assert.ok(!h.spawned[1]!.args.includes("--model"))
})

test("instructions are injected as a delimited stdin preamble (no system-prompt flag exists)", async () => {
  const h = harness([versionOk, happyRun])
  await h.worker.runAgent(spec({ instructions: "be terse" }), ctx())
  assert.equal(h.spawned[1]!.proc.stdin.chunks[0], "<instructions>\nbe terse\n</instructions>\n\ndo the thing")
})

test("errored tool parts map to an isError tool-result pair", async () => {
  const h = harness([
    versionOk,
    (p) => {
      p.pushLine({
        type: "tool_use",
        sessionID: "s",
        part: { callID: "c2", tool: "webfetch", state: { status: "error", input: { url: "x" }, error: "boom" } },
      })
      p.pushLine({ type: "text", sessionID: "s", part: { text: "ok" } })
      p.end(0)
    },
  ])
  const c = ctx()
  await h.worker.runAgent(spec(), c)
  const result = c.events.find((e) => e.kind === "tool-result") as Extract<WorkerProgress, { kind: "tool-result" }>
  assert.equal(result.isError, true)
  assert.equal(result.output, "boom")
})

test("an in-stream error event is fatal even when the process exits 0", async () => {
  const h = harness([
    versionOk,
    (p) => {
      p.pushLine({ type: "text", sessionID: "s", part: { text: "partial" } })
      p.pushLine({ type: "error", sessionID: "s", error: { name: "UnknownError", data: { message: "model exploded" } } })
      p.end(0)
    },
  ])
  await assert.rejects(h.worker.runAgent(spec(), ctx()), (err: unknown) => {
    assert.ok(err instanceof AgentError)
    assert.equal(err.code, "provider_error")
    assert.match(err.message, /model exploded/)
    return true
  })
})

test("ProviderAuthError classifies as provider_auth", async () => {
  const h = harness([
    versionOk,
    (p) => {
      p.pushLine({ type: "error", sessionID: "s", error: { name: "ProviderAuthError", data: { message: "no credentials" } } })
      p.end(0)
    },
  ])
  await assert.rejects(h.worker.runAgent(spec(), ctx()), (err: unknown) => {
    assert.ok(err instanceof AgentError)
    assert.equal(err.code, "provider_auth")
    return true
  })
})

test("'database is locked' exit is a RETRYABLE provider_busy (concurrent one-shot contention)", async () => {
  const h = harness([
    versionOk,
    (p) => {
      p.pushStderr("Error: Unexpected error, check log file\ndatabase is locked\n")
      p.end(1)
    },
  ])
  await assert.rejects(h.worker.runAgent(spec(), ctx()), (err: unknown) => {
    assert.ok(err instanceof AgentError)
    assert.equal(err.code, "provider_busy")
    assert.equal(err.retryable, true)
    return true
  })
})

test("exit 0 with no assistant text is no_result; nonzero exit is provider_exit with stderr tail", async () => {
  const h = harness([versionOk, (p) => p.end(0)])
  await assert.rejects(h.worker.runAgent(spec(), ctx()), (err: unknown) => err instanceof AgentError && err.code === "no_result")

  const h2 = harness([
    versionOk,
    (p) => {
      p.pushStderr("fatal: bad model\n")
      p.end(2)
    },
  ])
  await assert.rejects(h2.worker.runAgent(spec(), ctx()), (err: unknown) => {
    assert.ok(err instanceof AgentError)
    assert.equal(err.code, "provider_exit")
    assert.match(err.message, /bad model/)
    return true
  })
})

test("fail-closed pre-spawn rejections: read-only (with remedy), workspace-write, maxTurns, approval", async () => {
  const h = harness([]) // nothing may spawn
  for (const [over, pattern] of [
    [{ sandbox: "read-only" }, /set sandbox: "danger-full-access" to use provider "opencode"/],
    [{ sandbox: "workspace-write" }, /cannot enforce a "workspace-write" sandbox/],
    [{ maxTurns: 5 }, /no enforceable turn cap/],
    [{ approval: "on-request" }, /cannot surface approval requests/],
  ] as Array<[Partial<AgentSpec>, RegExp]>) {
    await assert.rejects(h.worker.runAgent(spec(over), ctx()), (err: unknown) => {
      assert.ok(err instanceof AgentError)
      assert.equal(err.code, "unsupported_option")
      assert.match(err.message, pattern)
      return true
    })
  }
  assert.equal(h.spawned.length, 0)
})

test("effort maps to opencode --variant", async () => {
  const efforts: Effort[] = ["none", "minimal", "low", "medium", "high", "xhigh", "max"]
  const h = harness([versionOk, ...efforts.map(() => happyRun)])

  for (const effort of efforts) {
    await h.worker.runAgent(spec({ effort }), ctx())
    const run = h.spawned.at(-1)
    assert.ok(run)
    const variant = run.args.indexOf("--variant")
    assert.notEqual(variant, -1)
    assert.deepEqual(run.args.slice(variant, variant + 2), ["--variant", effort])
  }
})

test("version preflight: below-minimum binary is refused with provider_outdated", async () => {
  const h = harness([
    (p) => {
      p.stdout.emit("data", "1.15.0\n")
      p.end(0)
    },
  ])
  await assert.rejects(h.worker.runAgent(spec(), ctx()), (err: unknown) => {
    assert.ok(err instanceof AgentError)
    assert.equal(err.code, "provider_outdated")
    assert.match(err.message, new RegExp(OPENCODE_MIN_VERSION.replace(/\./g, "\\.")))
    return true
  })
  assert.equal(h.spawned.length, 1)
})

test("version preflight runs once per worker instance", async () => {
  const h = harness([versionOk, happyRun, happyRun])
  await h.worker.runAgent(spec(), ctx())
  await h.worker.runAgent(spec(), ctx())
  const versionCalls = h.spawned.filter((s) => s.args[0] === "--version")
  assert.equal(versionCalls.length, 1)
  assert.equal(h.helpCalls.length, 1)
})

test("schema: silent extraction turn reuses the working session; usage sums; structured parses", async () => {
  const h = harness([
    versionOk,
    happyRun, // working turn (sessionID ses_1, usage 112/25/0.01)
    (p) => {
      p.pushLine({ type: "text", sessionID: "ses_1", part: { text: '{"answer": 42}' } })
      p.pushLine({
        type: "step_finish",
        sessionID: "ses_1",
        part: { cost: 0.002, tokens: { input: 10, output: 5, reasoning: 0, cache: { read: 0, write: 0 } } },
      })
      p.end(0)
    },
  ])
  const c = ctx()
  const schema = { type: "object", properties: { answer: { type: "number" } }, required: ["answer"] }
  const result = await h.worker.runAgent(spec({ schema, instructions: "be terse" }), c)

  const extraction = h.spawned[2]!
  const si = extraction.args.indexOf("--session")
  assert.ok(si >= 0, "extraction must reuse the working session")
  assert.equal(extraction.args[si + 1], "ses_1")
  // Instructions preamble reaches the extraction turn (the corrective retry path).
  assert.match(extraction.proc.stdin.chunks[0]!, /^<instructions>\nbe terse\n<\/instructions>/)
  assert.match(extraction.proc.stdin.chunks[0]!, /JSON Schema/)

  assert.deepEqual(result.structured, { answer: 42 })
  assert.deepEqual(result.usage, { inputTokens: 122, outputTokens: 30, costUsd: 0.012 })
  // The extraction turn is silent: no text/tool progress after the working turn's events.
  assert.equal(c.events.filter((e) => e.kind === "text").length, 1)
})

test("schema extraction turn preserves effort variant", async () => {
  const h = harness([
    versionOk,
    happyRun,
    (p) => {
      p.pushLine({ type: "text", sessionID: "ses_1", part: { text: '{"answer": 42}' } })
      p.end(0)
    },
  ])
  await h.worker.runAgent(spec({ effort: "max", schema: { type: "object", properties: { answer: { type: "number" } } } }), ctx())

  for (const run of h.spawned.filter((s) => s.args[0] === "run")) {
    const variant = run.args.indexOf("--variant")
    assert.notEqual(variant, -1)
    assert.deepEqual(run.args.slice(variant, variant + 2), ["--variant", "max"])
  }
})

test("schema: an unparseable extraction leaves structured undefined (runtime retries)", async () => {
  const h = harness([
    versionOk,
    happyRun,
    (p) => {
      p.pushLine({ type: "text", sessionID: "ses_1", part: { text: "sorry, no JSON here" } })
      p.end(0)
    },
  ])
  const result = await h.worker.runAgent(spec({ schema: { type: "object" } }), ctx())
  assert.equal(result.structured, undefined)
})

test("a pre-aborted signal short-circuits; mid-run abort interrupts", async () => {
  const pre = new AbortController()
  pre.abort()
  const h = harness([])
  await assert.rejects(h.worker.runAgent(spec(), ctx(pre.signal)), AgentInterrupted)
  assert.equal(h.spawned.length, 0)

  const ac = new AbortController()
  const h2 = harness([
    versionOk,
    (p) => {
      p.pushLine({ type: "text", sessionID: "s", part: { text: "working…" } })
      queueMicrotask(() => ac.abort())
    },
  ])
  await assert.rejects(h2.worker.runAgent(spec(), ctx(ac.signal)), AgentInterrupted)
  assert.deepEqual(h2.spawned[1]!.proc.kills, ["SIGTERM"])
})

test("unknown event types are ignored (forward compatibility)", async () => {
  const h = harness([
    versionOk,
    (p) => {
      p.pushLine({ type: "summary", sessionID: "s", whatever: true })
      p.pushLine({ type: "text", sessionID: "s", part: { text: "ok" } })
      p.end(0)
    },
  ])
  const result = await h.worker.runAgent(spec(), ctx())
  assert.equal(result.text, "ok")
})

test("multiple terminal text parts are separated, not run together", async () => {
  const h = harness([
    versionOk,
    (p) => {
      p.pushLine({ type: "text", sessionID: "s", part: { text: "First block." } })
      p.pushLine({ type: "text", sessionID: "s", part: { text: "Second block." } })
      p.end(0)
    },
  ])
  const result = await h.worker.runAgent(spec(), ctx())
  assert.equal(result.text, "First block.\n\nSecond block.")
})

test("V2 uses a private server, auto approvals, model variants and native tool IDs", async () => {
  const h = harness([versionV2, (p) => {
    p.pushLine({ type: "tool_use", sessionID: "ses_v2", part: { id: "call_v2", partID: "part_1", tool: "execute", state: { status: "completed", input: { code: "return 42" }, output: "42" } } })
    p.pushLine({ type: "text", sessionID: "ses_v2", part: { text: "done" } })
    p.end(0)
  }], v2Help)
  const c = ctx()
  await h.worker.runAgent(spec({ model: "openrouter/foo/bar#low", effort: "high" }), c)
  assert.deepEqual(h.spawned[1]!.args, ["run", "--standalone", "--format", "json", "--thinking", "--model", "openrouter/foo/bar#high", "--auto"])
  assert.deepEqual(h.bootCalls.map((call) => call.args), [["api", "--standalone", "get", "/api/info"]])
  const tools = c.events.filter((event) => event.kind === "tool" || event.kind === "tool-result")
  assert.equal(tools.length, 2)
  assert.ok(tools.every((event) => event.id === "call_v2"))
})

test("V2 preserves model variants without effort and leaves model selection to OpenCode when omitted", async () => {
  const h = harness([versionV2, happyRun, happyRun], v2Help)
  await h.worker.runAgent(spec({ model: "litellm/model#medium" }), ctx())
  assert.ok(h.spawned[1]!.args.includes("litellm/model#medium"))
  await h.worker.runAgent(spec(), ctx())
  assert.ok(!h.spawned[2]!.args.includes("--model"))
})

test("V2 effort without a model is rejected before a paid run", async () => {
  const h = harness([versionV2], v2Help)
  await assert.rejects(h.worker.runAgent(spec({ effort: "high" }), ctx()), /requires an explicit model/)
  assert.equal(h.spawned.length, 1)
})

test("V2 structured extraction reuses the session and selected variant", async () => {
  const h = harness([versionV2, happyRun, (p) => {
    p.pushLine({ type: "text", sessionID: "ses_1", part: { text: '{"answer":42}' } })
    p.end(0)
  }], v2Help)
  const result = await h.worker.runAgent(spec({ model: "litellm/model", effort: "low", schema: { type: "object", properties: { answer: { type: "number" } } } }), ctx())
  assert.deepEqual(result.structured, { answer: 42 })
  assert.deepEqual(h.spawned[2]!.args.slice(-2), ["--session", "ses_1"])
  for (const run of h.spawned.slice(1)) {
    assert.ok(run.args.includes("litellm/model#low"))
    assert.ok(run.args.includes("--standalone"))
    assert.ok(!run.args.includes("--variant"))
  }
})

test("V2 provider.auth is fatal even after text and a zero exit", async () => {
  const h = harness([versionV2, (p) => {
    p.pushLine({ type: "text", part: { text: "partial" } })
    p.pushLine({ type: "error", error: { type: "provider.auth", message: "Missing credentials", status: 401 } })
    p.end(0)
  }], v2Help)
  await assert.rejects(h.worker.runAgent(spec(), ctx()), (error: unknown) => error instanceof AgentError && error.code === "provider_auth" && error.message.includes("Missing credentials"))
})

test("modern V1 selects --auto when advertised", async () => {
  const h = harness([versionOk, happyRun], v1Help.replace("--dangerously-skip-permissions", "--auto"))
  await h.worker.runAgent(spec({ model: "provider/model", effort: "medium" }), ctx())
  assert.ok(h.spawned[1]!.args.includes("--auto"))
  assert.ok(h.spawned[1]!.args.includes("--variant"))
})

test("an incompatible CLI or unknown major fails preflight", async () => {
  const h = harness([versionV2], "--format --model")
  await assert.rejects(h.worker.runAgent(spec(), ctx()), /missing required flags/)
  const unknown = harness([(p) => { p.stdout.emit("data", "opencode v3.0.0\n"); p.end(0) }])
  await assert.rejects(unknown.worker.runAgent(spec(), ctx()), /unsupported OpenCode version/)
  assert.equal(unknown.helpCalls.length, 0)
})

test("V2 startup failures on plain stdout retain diagnostics", async () => {
  const h = harness([versionV2, (p) => {
    p.stdout.emit("data", "ERROR: private server could not start\n")
    p.end(1)
  }], v2Help)
  await assert.rejects(h.worker.runAgent(spec(), ctx()), /private server could not start/)
})

test("V2 recovers final usage from the current turn without double-counting earlier messages", async () => {
  const h = harness([versionV2, (p) => {
    p.pushLine({ type: "text", sessionID: "ses_usage", part: { messageID: "msg_current", text: "done" } })
    p.end(0)
  }], v2Help, [
    { type: "assistant", id: "msg_earlier", tokens: { input: 999, output: 999 }, cost: 9 },
    { type: "assistant", id: "msg_current", tokens: { input: 10, output: 5, reasoning: 2, cache: { read: 3, write: 1 } }, cost: 0.01 },
  ])
  const result = await h.worker.runAgent(spec(), ctx())
  assert.deepEqual(result.usage, { inputTokens: 14, outputTokens: 7, costUsd: 0.01 })
})

test("missing V2 usage does not invite automatic replay of completed work", async () => {
  const h = harness([versionV2, (p) => {
    p.pushLine({ type: "text", sessionID: "ses_usage", part: { messageID: "msg_current", text: "done" } })
    p.end(0)
  }], v2Help)
  await assert.rejects(h.worker.runAgent(spec(), ctx()), (error: unknown) => {
    assert.ok(error instanceof AgentError)
    assert.equal(error.code, "usage_unavailable")
    assert.equal(error.retryable, false)
    assert.match(error.message, /completed session ses_usage/)
    return true
  })
})
