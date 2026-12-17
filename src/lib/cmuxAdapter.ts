/**
 * cmux Workspace backend. cmux is the macOS TUI; workspaces surface in its
 * own app, so `accessHint` has nothing concise to emit. cmux can paint a
 * per-workspace status pill, which `open` applies best-effort.
 */

import { z } from "zod";

import { runCmux } from "./cmuxCli.ts";
import { TICKET_KEY, TICKET_PRIORITY, writeCmuxStatus } from "./cmuxStatusFields.ts";
import { deriveTicket } from "./prStageRules.ts";
import {
  type Adapter,
  isSignalAborted,
  runWorkspaceCommand,
  type WorkspaceCloseResult,
  type WorkspaceStatus,
} from "./workspaceAdapter.ts";
import { debug, errorMessage, log, logEvent } from "./util.ts";

export const cmuxAdapter: Adapter = {
  async open(spec, signal) {
    const title = spec.displayName ?? spec.name;
    const description = cmuxDescriptionFor(spec.name);
    let created: Awaited<ReturnType<typeof runCmux>>;
    try {
      created = await runCmux(
        {
          legacy: [
            "--json",
            "new-workspace",
            "--name",
            title,
            "--cwd",
            spec.cwd,
            "--command",
            spec.command,
            "--description",
            description,
          ],
          resource: [
            "--json",
            "workspace",
            "create",
            "--name",
            title,
            "--cwd",
            spec.cwd,
            "--shell",
            spec.command,
          ],
        },
        signal,
      );
    } catch (error) {
      await closeWorkspaceLeakedByFailedOpen(error, spec.name, signal);
      throw error;
    }
    const workspaceId = extractCmuxOpenId(created.output);
    if (workspaceId === undefined) {
      log(
        `cmux returned unrecognized output creating the workspace for ${spec.name}; if a workspace was created, close it in cmux by hand.`,
      );
      throw new Error(`Unexpected cmux output: ${created.output}`);
    }
    if (created.dialect === "resource") {
      await stampCmuxDescription({ workspaceId, description, taskId: spec.name, signal });
    }
    if (spec.url !== undefined) {
      await applyCmuxStatusBestEffort({
        workspaceId,
        key: "task",
        status: { text: cmuxTaskLinkText(spec.url) },
        format: "markdown",
        workspaceName: spec.name,
        signal,
      });
    }
    if (spec.status !== undefined) {
      await applyCmuxStatusBestEffort({
        workspaceId,
        key: "agent",
        status: spec.status,
        workspaceName: spec.name,
        signal,
      });
    }
    await writeCrewTicketBestEffort({
      workspaceId,
      taskId: spec.name,
      derivedTicket: deriveTicket({
        title: spec.displayName ?? spec.name,
        currentDirectory: spec.cwd,
      }),
      ...(signal === undefined ? {} : { signal }),
    });
  },
  async list(signal) {
    const raw = await listCmuxRaw(signal);
    return raw?.map((ws) => ({ name: cmuxTaskId(ws) }));
  },
  async close(name, signal) {
    const raw = await listCmuxRaw(signal);
    if (raw === undefined) {
      // cmux v2 `workspace.close` rejects titles, so forwarding `name`
      // would always fail. The list failure has already been logged by
      // `listCmuxRaw`; bail rather than guarantee a downstream error.
      debug(`cmux workspace close skipped for ${name}: workspace list failed, no usable id`);
      return { kind: "unavailable" };
    }
    const matches = raw.filter((ws) => cmuxTaskId(ws) === name);
    if (matches.length === 0) {
      return { kind: "missing" };
    }
    if (matches.length > 1) {
      // A single task id maps to many cmux workspaces only after a leaked launch
      // or session-restore duplication. Surface the leak so it's observable
      // rather than silently reconciled away.
      logEvent("cmux_close", {
        outcome: "duplicate_markers",
        task: name,
        duplicates: matches.length,
      });
    }
    return await closeAllCmuxMatches(matches, signal);
  },
  accessHint(_name) {
    // cmux is a TUI; users surface workspaces by launching the cmux app,
    // not a shell command. No useful hint to emit.
    return undefined;
  },
};

/**
 * Stable per-workspace task-id marker stamped into cmux's `description` when
 * crew creates the workspace. Identity keys on this, not the title — a user
 * renaming a panel must not make crew lose track of the workspace. Workspaces
 * created before the marker existed carry no description; `cmuxTaskId` falls
 * back to the title for those.
 */
const CMUX_DESCRIPTION_MARKER_PREFIX = "groundcrew:";

function cmuxDescriptionFor(taskId: string): string {
  return `${CMUX_DESCRIPTION_MARKER_PREFIX}${taskId}`;
}

/**
 * cmux 2.0 cannot set a description at creation, so `open` stamps the
 * identity marker right after. Without the marker crew cannot find the
 * workspace again once its title differs from the task id, so a failed stamp
 * closes the new workspace and fails the launch rather than strand it.
 */
const MARKER_ROLLBACK_TIMEOUT_MS = 10_000;

async function stampCmuxDescription(input: {
  workspaceId: string;
  description: string;
  taskId: string;
  signal?: AbortSignal | undefined;
}): Promise<void> {
  const { workspaceId, description, taskId, signal } = input;
  try {
    await runWorkspaceCommand(
      "cmux",
      ["workspace", workspaceId, "update", "--description", description],
      signal,
    );
  } catch (error) {
    try {
      // A fresh deadline: when shutdown aborted the update, `signal` is already
      // aborted and would stop the close before it starts.
      await closeCmuxWorkspace(workspaceId, AbortSignal.timeout(MARKER_ROLLBACK_TIMEOUT_MS));
    } catch (closeError) {
      log(
        `cmux workspace ${workspaceId} for ${taskId} has no task marker and could not be closed (${errorMessage(closeError)}); close it in cmux by hand.`,
      );
    }
    throw error;
  }
}

function cmuxTaskId(ws: CmuxRawWorkspace): string {
  if (ws.description !== null && ws.description.startsWith(CMUX_DESCRIPTION_MARKER_PREFIX)) {
    const marked = ws.description.slice(CMUX_DESCRIPTION_MARKER_PREFIX.length);
    if (marked.length > 0) {
      return marked;
    }
  }
  return ws.title;
}

interface CmuxRawWorkspace {
  title: string;
  /** Stable UUID handle. v2 RPC requires this for workspace.close / etc. */
  id: string;
  /** cmux per-workspace description; carries the task-id marker, or null for legacy workspaces. */
  description: string | null;
  /** cmux's reported cwd for the workspace, when present. */
  currentDirectory?: string;
}

const cmuxListedWorkspaceSchema = z.object({
  /** Pre-2.0 cmux. */
  title: z.string().nullish(),
  /** cmux 2.0. */
  name: z.string().nullish(),
  ref: z.string().optional(),
  id: z.string().optional(),
  /** Pre-2.0 cmux. */
  description: z.string().nullish(),
  /** cmux 2.0 keeps the description under `extra`. */
  extra: z.object({ description: z.string().nullish() }).nullish(),
  current_directory: z.string().optional(),
});

/** Pre-2.0 cmux wraps the list in `{ workspaces }`; cmux 2.0 prints the bare array. */
const cmuxWorkspaceListSchema = z.union([
  z.array(cmuxListedWorkspaceSchema),
  z
    .object({ workspaces: z.array(cmuxListedWorkspaceSchema).default([]) })
    .transform((list) => list.workspaces),
]);

function parseCmuxList(output: string): CmuxRawWorkspace[] {
  const items: CmuxRawWorkspace[] = [];
  for (const ws of cmuxWorkspaceListSchema.parse(JSON.parse(output))) {
    const title = ws.title ?? ws.name ?? "";
    if (title.length === 0) {
      continue;
    }
    const id = pickCmuxId(ws);
    if (id === undefined) {
      debug(
        `cmux workspace list returned workspace "${title}" without a usable id or ref; skipping`,
      );
      continue;
    }
    items.push({
      title,
      id,
      description: ws.description ?? ws.extra?.description ?? null,
      ...(ws.current_directory === undefined ? {} : { currentDirectory: ws.current_directory }),
    });
  }
  return items;
}

/**
 * The stable workspace handle cmux v2 expects in JSON-RPC params. Prefer
 * the UUID; fall back to the legacy `workspace:N` short ref when older
 * cmux builds don't surface it. Returns `undefined` when neither is
 * available — cmux v2 `workspace.close` rejects titles, so we must never
 * forward `title` as a workspace handle.
 */
function pickCmuxId(ws: { ref?: string | undefined; id?: string | undefined }): string | undefined {
  if (typeof ws.id === "string" && ws.id.length > 0) {
    return ws.id;
  }
  if (typeof ws.ref === "string" && ws.ref.length > 0) {
    return ws.ref;
  }
  return undefined;
}

async function listCmuxRaw(signal?: AbortSignal): Promise<CmuxRawWorkspace[] | undefined> {
  try {
    return parseCmuxList(
      await runWorkspaceCommand("cmux", ["--json", "workspace", "list"], signal),
    );
  } catch (error) {
    if (isSignalAborted(signal)) {
      throw error;
    }
    debug(`cmux workspace list failed: ${errorMessage(error)}`);
    return undefined;
  }
}

/** A live cmux workspace, shaped for `pr-stage-sync` matching: its stable id (to target with `set-status`/`clear-status`), the task id it carries (or its title, for legacy workspaces), its title, and cmux's reported cwd. */
export interface CmuxWorkspaceSummary {
  /** Stable id to pass as `--workspace` to status commands. */
  id: string;
  taskId: string;
  title: string;
  currentDirectory: string | undefined;
}

/**
 * Enumerates live cmux workspaces for `pr-stage-sync`, independent of the
 * `Adapter.list()` contract (which returns only `{name}` for workspace-probe
 * purposes). Returns `undefined` on the same unavailable-vs-empty terms as
 * `listCmuxRaw`.
 */
export async function listCmuxWorkspaceSummaries(
  signal?: AbortSignal,
): Promise<CmuxWorkspaceSummary[] | undefined> {
  const raw = await listCmuxRaw(signal);
  return raw?.map((ws) => ({
    id: ws.id,
    taskId: cmuxTaskId(ws),
    title: ws.title,
    currentDirectory: ws.currentDirectory,
  }));
}

function extractCmuxOpenId(output: string): string | undefined {
  try {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- cmux --json prints a workspace_id/ref object; cmux 2.0 nests it under `value`
    const parsed = JSON.parse(output) as {
      value?: { workspace_id?: string };
      workspace_id?: string;
      workspace_ref?: string;
      id?: string;
      ref?: string;
    };
    const uuid = parsed.value?.workspace_id ?? parsed.workspace_id ?? parsed.id ?? "";
    if (uuid.length > 0) {
      return uuid;
    }
    const ref = parsed.workspace_ref ?? parsed.ref ?? "";
    if (ref.length > 0) {
      return ref;
    }
  } catch {
    /* not JSON; fall through to regex */
  }
  const match = /workspace:\d+/.exec(output);
  return match ? match[0] : undefined;
}

interface CmuxStatusInput {
  workspaceId: string;
  key: "agent" | "task";
  status: WorkspaceStatus;
  format?: "plain" | "markdown";
  workspaceName: string;
  signal?: AbortSignal | undefined;
}

/**
 * Written the moment a workspace exists, so a brand-new ticket-shaped
 * workspace shows its ticket pill and `Cleanup workspace` action
 * immediately, without waiting on an orchestrator tick (`pr-stage-sync.ts`'s
 * ticket-only pass covers every tick after this one, including when
 * `cmux.prStages.enabled` is false). `derivedTicket` must use the exact same
 * `deriveTicket` rule the sync loop applies on every subsequent tick — a raw
 * task id (which may be a whole branch slug, lowercase, or carry no ticket
 * at all) would disagree with that derivation and either flicker to a
 * different value or paint a bogus Linear link on the very first sync.
 * `undefined` skips the write entirely rather than clearing a key that was
 * never set. Sidebar metadata is best-effort for the same reason
 * `applyCmuxStatusBestEffort` is: a cmux build that dropped `set-status`
 * must never fail workspace creation.
 */
async function writeCrewTicketBestEffort(input: {
  workspaceId: string;
  taskId: string;
  derivedTicket: string | undefined;
  signal?: AbortSignal;
}): Promise<void> {
  if (input.derivedTicket === undefined) {
    return;
  }
  try {
    await writeCmuxStatus(
      input.workspaceId,
      { key: TICKET_KEY, priority: TICKET_PRIORITY, value: input.derivedTicket },
      input.signal,
    );
  } catch (error) {
    if (!isCmuxSetStatusUnsupported(error)) {
      debug(
        `cmux crew_ticket write failed for ${input.taskId} (continuing): ${errorMessage(error)}`,
      );
    }
  }
}

async function applyCmuxStatusBestEffort(input: CmuxStatusInput): Promise<void> {
  try {
    await applyCmuxStatus(input);
  } catch (error) {
    // Sidebar metadata is best-effort. cmux v2+ dropped `set-status` entirely,
    // so swallow that specific gap silently; surface anything else so a real
    // regression doesn't hide behind the same swallow.
    if (!isCmuxSetStatusUnsupported(error)) {
      debug(
        `cmux set-status failed for ${input.workspaceName} (continuing): ${errorMessage(error)}`,
      );
    }
  }
}

/** cmux 2.0 has no `--format`; it stores the text as given. */
async function applyCmuxStatus(input: Omit<CmuxStatusInput, "workspaceName">): Promise<void> {
  const { status } = input;
  const styling = [
    ...(status.icon === undefined ? [] : ["--icon", status.icon]),
    ...(status.color === undefined ? [] : ["--color", status.color]),
  ];
  await runCmux(
    {
      legacy: [
        "set-status",
        input.key,
        status.text,
        ...styling,
        ...(input.format === undefined ? [] : ["--format", input.format]),
        "--workspace",
        input.workspaceId,
      ],
      resource: [
        "workspace",
        input.workspaceId,
        "status",
        "set",
        input.key,
        status.text,
        ...styling,
      ],
    },
    input.signal,
  );
}

function cmuxTaskLinkText(url: string): string {
  let label: string;
  try {
    label = new URL(url).hostname === "linear.app" ? "Linear ↗" : "Issue ↗";
  } catch {
    label = "Issue ↗";
  }
  const markdownUrl = url
    .replaceAll("\\", "\\\\")
    .replaceAll(")", "\\)")
    .replaceAll("\r", "%0D")
    .replaceAll("\n", "%0A");
  return `[${label}](${markdownUrl})`;
}

/**
 * Closes every workspace sharing the requested marker. Closes run sequentially:
 * a failure path re-lists cmux to confirm the workspace is gone, and firing N
 * mutations plus N confirmation lists concurrently would race on that shared
 * state. Each match is attempted even when an earlier one fails, so a single
 * stuck duplicate can't orphan the rest; a confirmed-still-present failure is
 * collected and rethrown only after the loop (preserving single-match
 * semantics). A failure that cannot be confirmed yields `unavailable`; `closed`
 * wins only when every match is gone.
 */
async function closeAllCmuxMatches(
  matches: readonly CmuxRawWorkspace[],
  signal?: AbortSignal,
): Promise<WorkspaceCloseResult> {
  let unavailable: { kind: "unavailable"; error?: unknown } | undefined;
  const errors: unknown[] = [];
  for (const match of matches) {
    try {
      const result = await closeCmuxMatch(match, signal);
      if (result.kind === "unavailable") {
        unavailable = result;
      }
    } catch (error) {
      if (isSignalAborted(signal)) {
        throw error;
      }
      errors.push(error);
    }
  }
  if (errors.length > 0) {
    throw errors.length === 1 ? errors[0] : new AggregateError(errors);
  }
  return unavailable ?? { kind: "closed" };
}

async function closeCmuxMatch(
  match: CmuxRawWorkspace,
  signal?: AbortSignal,
): Promise<{ kind: "closed" } | { kind: "unavailable"; error?: unknown }> {
  try {
    await closeCmuxWorkspace(match.id, signal);
    return { kind: "closed" };
  } catch (error) {
    if (isSignalAborted(signal)) {
      throw error;
    }
    const remaining = await listCmuxRaw(signal);
    if (remaining === undefined) {
      return { kind: "unavailable", error };
    }
    const isStillPresent = remaining.some((ws) => ws.id === match.id);
    if (!isStillPresent) {
      return { kind: "closed" };
    }
    throw error;
  }
}

async function closeCmuxWorkspace(workspaceId: string, signal?: AbortSignal): Promise<void> {
  await runCmux(
    {
      legacy: ["close-workspace", "--workspace", workspaceId],
      resource: ["workspace", workspaceId, "close"],
    },
    signal,
  );
}

/**
 * cmux occasionally exits non-zero from workspace creation while still having
 * created the workspace (a known flake where it also lands in the wrong `--cwd`).
 * The id rides along in the failed command's captured output, so recover it and
 * close that exact workspace by id — a failed launch must not strand an orphan
 * tagged with the task's `groundcrew:<taskId>` marker. Closing by the recovered
 * id needs no workspace list, so it survives a concurrent list failure that
 * would defeat re-enumeration. Re-enumeration close is unsafe here anyway; we
 * hold the precise id cmux returned, so there is no same-named-sibling risk.
 */
async function closeWorkspaceLeakedByFailedOpen(
  error: unknown,
  name: string,
  signal?: AbortSignal,
): Promise<void> {
  if (isSignalAborted(signal)) {
    return;
  }
  const workspaceId = extractCmuxOpenIdFromFailure(error);
  if (workspaceId === undefined) {
    return;
  }
  try {
    await closeCmuxWorkspace(workspaceId, signal);
    debug(
      `cmux workspace creation for ${name} exited non-zero but had created ${workspaceId}; closed the leaked workspace.`,
    );
  } catch (closeError) {
    log(
      `cmux workspace creation for ${name} exited non-zero and left workspace ${workspaceId}; automatic close failed (${errorMessage(closeError)}). Close it in cmux by hand.`,
    );
  }
}

/**
 * Recover the created workspace id from a failed workspace creation. Parse only
 * the captured stdout slice of the command error's message (see
 * `normalizeCommandError`), never the whole message — matching against stderr
 * or the echoed command line risks grabbing an unrelated `workspace:N` and
 * closing the wrong workspace. The slice is the same shape the success path
 * sees, so `extractCmuxOpenId` handles both the `--json` id object and a bare
 * `workspace:N` ref.
 */
function extractCmuxOpenIdFromFailure(error: unknown): string | undefined {
  const stdout = cmuxStdoutFromFailureMessage(errorMessage(error));
  return stdout === undefined ? undefined : extractCmuxOpenId(stdout);
}

function cmuxStdoutFromFailureMessage(message: string): string | undefined {
  return /\nStdout:\n([\s\S]*?)(?:\nCause: |$)/.exec(message)?.[1];
}

function isCmuxSetStatusUnsupported(error: unknown): boolean {
  return errorMessage(error).includes('unknown command "set-status"');
}
