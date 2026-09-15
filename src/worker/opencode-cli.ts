import { AgentError } from "./index.js"
import { parseVersion, versionAtLeast } from "./subprocess-jsonl.js"

export const OPENCODE_MIN_VERSION = "1.16.2"
export const OPENCODE_V2_MIN_VERSION = "2.0.0"

export interface OpencodeCli {
  major: 1 | 2
  approvalFlag: "--auto" | "--dangerously-skip-permissions"
}

/** Validate the selected binary, rather than inferring its API from its filename. */
export function opencodeMajor(version: string): 1 | 2 {
  const major = parseVersion(version)?.[0]
  if (major !== 1 && major !== 2) {
    throw new AgentError({
      provider: "opencode", code: "provider_unsupported",
      message: `unsupported OpenCode version ${version || "(unknown)"}; expected V1 >= ${OPENCODE_MIN_VERSION} or V2 >= ${OPENCODE_V2_MIN_VERSION}`,
    })
  }
  const minimum = major === 2 ? OPENCODE_V2_MIN_VERSION : OPENCODE_MIN_VERSION
  if (!versionAtLeast(version, minimum)) {
    throw new AgentError({
      provider: "opencode", code: "provider_outdated",
      message: `OpenCode ${version} — OUTDATED (< ${minimum}); upgrade the selected CLI`,
    })
  }
  return major
}

/** V1 also renamed its approval flag. Help is the authority for the installed CLI. */
export function resolveOpencodeCli(major: 1 | 2, help: string): OpencodeCli {
  const has = (flag: string) => new RegExp(`(?:^|\\s)${flag}(?=\\s|,|$)`, "m").test(help)
  const approvalFlag = has("--auto") ? "--auto" : major === 1 && has("--dangerously-skip-permissions") ? "--dangerously-skip-permissions" : undefined
  const required = ["--format", "--model", "--session", "--thinking", major === 2 ? "--standalone" : "--variant"]
  const missing = required.filter((flag) => !has(flag))
  if (!approvalFlag || missing.length) {
    throw new AgentError({
      provider: "opencode", code: "provider_unsupported",
      message: `OpenCode V${major} run CLI is missing required flags: ${[...missing, ...approvalFlag ? [] : ["--auto"]].join(", ")}. Check OPENCODE_BIN.`,
    })
  }
  return { major, approvalFlag }
}

export function opencodeModel(model: string | undefined, effort: string | undefined, cli: OpencodeCli): string | undefined {
  if (cli.major === 1 || !effort) return model
  if (!model) {
    throw new AgentError({
      provider: "opencode", code: "unsupported_option",
      message: "OpenCode V2 requires an explicit model when setting effort; pass model: 'provider/model' with provider: 'opencode'.",
    })
  }
  // An explicit effort takes precedence over a variant already present in the model.
  return `${model.split("#", 1)[0]}#${effort}`
}
