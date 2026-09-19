// Exercise the installed CLI boundary: completed evidence survives deadline cancellation,
// and provider children terminate even when one ignores SIGTERM.
import { test } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, writeFileSync, readFileSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

for (const major of [1, 2]) {
  test(`V${major}: CLI deadline cancellation preserves evidence and terminates children`, { timeout: 20_000 }, () => {
    const dir = mkdtempSync(join(tmpdir(), "omega-cancel-"))
    try {
      const fixture = join(dir, "opencode.cjs")
      writeFileSync(fixture, `#!${process.execPath}
const fs = require("node:fs");
if (process.argv.includes("--version")) { console.log("${major}.16.2"); process.exit(0); }
if (process.argv.includes("--help")) { console.log("--format --model --session --thinking --standalone --auto --variant"); process.exit(0); }
if (process.argv[2] === "api") { console.log("{}"); process.exit(0); }
let prompt = "";
process.stdin.on("data", chunk => prompt += chunk);
process.stdin.on("end", () => {
  if (prompt.includes("completed")) {
    console.log(JSON.stringify({type:"text",part:{text:"checked-evidence"}}));
    return;
  }
  const key = prompt.includes("hang-kill") ? "hang-kill" : "hang-term";
  fs.writeFileSync(key + ".pid", String(process.pid));
  process.on("SIGTERM", () => {
    fs.writeFileSync(key + ".term", "received");
    if (key === "hang-term") process.exit(0);
  });
  setInterval(() => {}, 1000);
});
`, { mode: 0o755 })
      const workflow = join(dir, "cancel.workflow.js")
      writeFileSync(workflow, `export const meta = {name:"cancel-contract",description:"Deadline cancellation"};
const completed = await agent("completed", {key:"completed"});
const pending = ["hang-term", "hang-kill"].map(key => agent(key, {key}));
const deadline = new Error("research deadline");
let timer;
try {
  await Promise.race([Promise.all(pending), new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(deadline);
      cancelAgent("hang-term");
      cancelAgent("hang-kill");
    }, 1500);
  })]);
  throw new Error("deadline did not fire");
} catch (error) {
  if (error !== deadline) throw error;
  return {evidence:completed,stoppedBecause:"time-budget"};
} finally { clearTimeout(timer); }
`)
      const installed = process.env.OMEGACODE_CANCELLATION_TEST_BIN
      const result = spawnSync(installed ?? process.execPath, [
        ...(installed ? [] : ["--import", import.meta.resolve("tsx"), join(process.cwd(), "src/cli.ts")]),
        "run", workflow, "--provider", "opencode", "--model", "test/local",
        "--sandbox", "danger-full-access", "--json", "--no-serve",
      ], { cwd: dir, env: { ...process.env, OMEGACODE_HOME: join(dir, "home"), OPENCODE_BIN: fixture }, encoding: "utf8", timeout: 15_000 })
      assert.ifError(result.error)
      assert.equal(result.status, 0, result.stderr + result.stdout)
      const envelope = JSON.parse(result.stdout)
      assert.equal(envelope.status, "completed", envelope.error)
      assert.deepEqual(envelope.result, { evidence: "checked-evidence", stoppedBecause: "time-budget" })
      for (const key of ["hang-term", "hang-kill"]) {
        assert.equal(readFileSync(join(dir, key + ".term"), "utf8"), "received")
        const pid = Number(readFileSync(join(dir, key + ".pid"), "utf8"))
        assert.throws(() => process.kill(pid, 0), { code: "ESRCH" })
      }
    } finally {
      for (const file of readdirSync(dir).filter(file => file.endsWith(".pid"))) {
        try { process.kill(Number(readFileSync(join(dir, file), "utf8")), "SIGKILL") } catch {}
      }
      rmSync(dir, { recursive: true, force: true })
    }
  })
}
