/**
 * Runs cmux commands against either CLI generation. Pre-2.0 cmux takes flat
 * commands (`new-workspace`, `set-status --workspace <id>`); cmux 2.0 replaced
 * them with resource-scoped ones (`workspace create`, `workspace <id> status
 * set`) and rejects the flat names with `unknown resource scope "<name>"`.
 *
 * Each call tries the legacy form first and falls back to the resource form on
 * that rejection. The first fallback is remembered for the rest of the process,
 * so a cmux 2.0 host pays the failed legacy call once, not on every command.
 */

import { runWorkspaceCommand } from "./workspaceAdapter.ts";

type CmuxDialect = "legacy" | "resource";

export interface CmuxInvocation {
  legacy: readonly string[];
  resource: readonly string[];
}

export interface CmuxResult {
  dialect: CmuxDialect;
  output: string;
}

let knownDialect: CmuxDialect | undefined;

export async function runCmux(
  invocation: CmuxInvocation,
  signal?: AbortSignal,
): Promise<CmuxResult> {
  if (knownDialect !== "resource") {
    try {
      const output = await runWorkspaceCommand("cmux", invocation.legacy, signal);
      return { dialect: "legacy", output };
    } catch (error) {
      if (!isCmuxUnknownResourceScope({ error, command: legacyCommandName(invocation.legacy) })) {
        throw error;
      }
      knownDialect = "resource";
    }
  }
  const output = await runWorkspaceCommand("cmux", invocation.resource, signal);
  return { dialect: "resource", output };
}

/**
 * True when cmux 2.0+ rejected the pre-2.0 `command`. Reads the captured stderr
 * that `commandRunner` keeps on the error's `cause`, never the message: the
 * message also echoes the command line, whose arguments (a task title passed to
 * `--name`, say) may contain the same words or even a fake `Stderr:` section.
 * cmux prints the diagnostic as plain text or, under `--json`, inside a JSON
 * string, so the quotes around the command name may be escaped.
 */
export function isCmuxUnknownResourceScope(input: { error: unknown; command: string }): boolean {
  const stderr = capturedStderr(input.error);
  return (
    stderr !== undefined &&
    (stderr.includes(`unknown resource scope "${input.command}"`) ||
      stderr.includes(`unknown resource scope \\"${input.command}\\"`))
  );
}

function legacyCommandName(arguments_: readonly string[]): string {
  /* v8 ignore next @preserve -- every legacy invocation names a command */
  return arguments_.find((argument) => !argument.startsWith("--")) ?? "";
}

function capturedStderr(error: unknown): string | undefined {
  const cause: unknown = error instanceof Error ? error.cause : undefined;
  if (typeof cause !== "object" || cause === null || !("stderr" in cause)) {
    return undefined;
  }
  const { stderr } = cause;
  if (typeof stderr === "string") {
    return stderr;
  }
  return Buffer.isBuffer(stderr) ? stderr.toString("utf8") : undefined;
}

/** Forgets the remembered dialect, so each test starts from the legacy-first probe. */
export function resetCmuxDialect(): void {
  knownDialect = undefined;
}
