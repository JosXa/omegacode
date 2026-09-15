# OpenCode V2 testing and contribution

The `opencode-v2` branch in the fork is for regular personal use before proposing the
OpenCode changes upstream. Keep the implementation compatible with supported V1
installations so the eventual contribution can be reviewed as one backend improvement.

## CLI contract

`OPENCODE_BIN` selects the executable. The same selection is used by the worker and
`omegacode doctor`. The executable's version and `run --help` determine its contract;
the filename does not determine whether it is V1 or V2.

| Behavior | V1 | V2 |
| --- | --- | --- |
| Effort | `--variant effort` | `--model provider/model#effort` |
| Approval | Advertised `--auto` or legacy approval flag | `--auto` |
| Process lifetime | One CLI per turn | One CLI and private server per turn |
| Structured output | Second turn using `--session` | Second turn using `--session` |
| Tool call identifier | `callID` | `id` |
| Authentication errors | `ProviderAuthError` | `provider.auth` |
| Usage | Streamed step totals | Persisted current-turn message totals |

Both versions receive prompts on stdin and retain the existing full-access-only
sandbox restriction. V2's `--auto` approves prompts that are not explicitly denied;
it does not bypass a configured deny rule. Credentials and configuration are inherited
from the environment selected by the caller.

V2 may finish its JSON stream before the final usage event arrives. The worker reads
persisted usage through the session API and counts only message IDs emitted by the
current turn. This includes final responses without double-counting the working turn
when extracting structured output. A failure to read usage is reported without
automatically replaying completed agent work.

Before concurrent V2 turns start, the worker runs one `api --standalone get /api/health`
probe to initialize the configured database. This avoids concurrent schema bootstrap
within one workflow. Separate Omegacode processes sharing a brand-new data directory
should initialize OpenCode once before starting together.

## Repeatable checks

```sh
npm ci
npm run typecheck
npm test
npm run build
OPENCODE_V2_TEST_BIN=/absolute/path/to/opencode2 \
  node --test --import tsx test/opencode-v2-live.test.ts
```

The opt-in native test uses an isolated home, config and database plus a local model
fixture. It covers stdin delivery, native tool calls, variant selection, session reuse
for structured output, parallel agents and cancellation of the private server request.
It uses no real provider credentials.

For daily use, build this branch and select its CLI with a local installation or
launcher. Keep `OPENCODE_BIN` and `OPENCODE_CONFIG_DIR` explicit when testing V1 and
V2 side by side. Use the existing run journals for evidence rather than adding personal
credentials or workflow content to this repository.

## Before contributing upstream

- Use the branch for several months of ordinary reviews, research and editing workflows.
- Exercise plain text and schema results, parallel worktrees, cancellation and resume.
- Check model variants and tool results on more than one provider.
- Repeat the native test after OpenCode upgrades and retain the failing cases as regressions.
- Verify V1 behavior and test each operating system claimed by the contribution.
- Refresh from upstream, keep the diff limited to OpenCode support and its documentation,
  and summarize verified versions and remaining limitations in the eventual pull request.

Elapsed time alone is not the acceptance criterion. The contribution should include
reproducible checks and evidence from normal use. Publication or opening an upstream
pull request is a separate step after that testing period.
