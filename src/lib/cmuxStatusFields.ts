/**
 * Arbitrary-key cmux sidebar status read/write, for the `crew_stage` /
 * `crew_ticket` / `crew_labels` / `crew_poller_heartbeat` fields `pr-stage-sync`
 * owns. Deliberately separate from `cmuxAdapter.ts`'s `Adapter` implementation,
 * whose `set-status` helper is typed to the two keys (`"agent" | "task"`) the
 * workspace-lifecycle contract uses — these keys are a different namespace
 * with their own priorities, so a shared untyped-key helper would weaken both.
 */

import { z } from "zod";

import { runCmux } from "./cmuxCli.ts";

/**
 * Shared by `cmuxAdapter.ts` (writes it once, from the task id, the moment a
 * cmux workspace is created — so a custom sidebar has a ticket to show
 * before any watch-loop tick ever runs) and `prStageSync.ts` (keeps it
 * current on every tick, including when `cmux.prStages.enabled` is false).
 */
export const TICKET_KEY = "crew_ticket";
export const TICKET_PRIORITY = -11;

/**
 * Every shown PR for the task, encoded by `prStageRules.ts#encodePrStatuses`
 * so the cmux sidebar can render one line per PR without re-deriving stage
 * from scratch per row. Written by `prStageSync.ts` alongside `crew_stage`
 * (which carries just the single most urgent stage across these PRs) and
 * `crew_labels` (which describes the same most-urgent, "stage-driving" PR).
 */
export const PULL_REQUESTS_KEY = "crew_prs";
export const PULL_REQUESTS_PRIORITY = -14;

export interface CmuxStatusWrite {
  key: string;
  priority: number;
  /** Empty string clears the key; otherwise it is set verbatim. */
  value: string;
}

/**
 * Parses pre-2.0 `cmux list-status`'s `key=value [attr=val ...]` lines into a
 * key -> value map. A value is the token immediately after `=`, up to the
 * next whitespace — matching the retired bash poller's `sed` extraction, so
 * the two stay byte-for-byte comparable during cutover.
 */
export function parseCmuxStatusLines(output: string): Map<string, string> {
  const result = new Map<string, string>();
  for (const rawLine of output.split("\n")) {
    const line = rawLine.trim();
    if (line.length === 0) {
      continue;
    }
    const equalsIndex = line.indexOf("=");
    if (equalsIndex <= 0) {
      continue;
    }
    const key = line.slice(0, equalsIndex);
    const rest = line.slice(equalsIndex + 1);
    const spaceIndex = rest.indexOf(" ");
    const value = spaceIndex === -1 ? rest : rest.slice(0, spaceIndex);
    result.set(key, value);
  }
  return result;
}

export async function readCmuxStatus(
  workspaceId: string,
  signal?: AbortSignal,
): Promise<Map<string, string>> {
  const { dialect, output } = await runCmux(
    {
      legacy: ["list-status", "--workspace", workspaceId],
      resource: ["--json", "workspace", workspaceId, "status", "list"],
    },
    signal,
  );
  return dialect === "legacy" ? parseCmuxStatusLines(output) : parseCmuxStatusJson(output);
}

const cmuxStatusListSchema = z.array(
  z.object({
    entries: z.array(z.object({ key: z.string(), text: z.string() })),
  }),
);

/**
 * Parses cmux 2.0's `--json workspace <id> status list` output into a
 * key -> value map. Unlike the legacy line format, the JSON carries each
 * value whole, spaces included.
 */
export function parseCmuxStatusJson(output: string): Map<string, string> {
  const [record] = cmuxStatusListSchema.parse(JSON.parse(output));
  return new Map(record?.entries.map((entry) => [entry.key, entry.text]));
}

/**
 * Sets `write.key`, or clears it when `write.value` is empty. cmux 2.0 has no
 * status priority, so `write.priority` applies only on pre-2.0 cmux.
 */
export async function writeCmuxStatus(
  workspaceId: string,
  write: CmuxStatusWrite,
  signal?: AbortSignal,
): Promise<void> {
  if (write.value.length === 0) {
    await runCmux(
      {
        legacy: ["clear-status", write.key, "--workspace", workspaceId],
        resource: ["workspace", workspaceId, "status", "clear", write.key],
      },
      signal,
    );
    return;
  }
  await runCmux(
    {
      legacy: [
        "set-status",
        write.key,
        write.value,
        "--priority",
        String(write.priority),
        "--workspace",
        workspaceId,
      ],
      resource: ["workspace", workspaceId, "status", "set", write.key, write.value],
    },
    signal,
  );
}
