import { cmuxAdapter, listCmuxWorkspaceSummaries } from "./cmuxAdapter.ts";
import { resetCmuxDialect } from "./cmuxCli.ts";
import { readCmuxStatus, writeCmuxStatus } from "./cmuxStatusFields.ts";
import type { RunCommandOptions } from "./commandRunner.ts";
import { log } from "./util.ts";
import type * as utilModule from "./util.ts";

type RunCommandAsyncMock = (
  command: string,
  arguments_: readonly string[],
  options?: RunCommandOptions,
) => Promise<string>;

const runCommandMock = vi.hoisted(() => vi.fn<RunCommandAsyncMock>());

vi.mock(import("./commandRunner.ts"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    runCommandAsync: runCommandMock as unknown as typeof actual.runCommandAsync,
  };
});

vi.mock(import("./util.ts"), async (importOriginal) => {
  const actual = await importOriginal<typeof utilModule>();
  return { ...actual, log: vi.fn<typeof actual.log>() };
});

const logMock = vi.mocked(log);

const LEGACY_COMMANDS = new Set([
  "new-workspace",
  "close-workspace",
  "set-status",
  "clear-status",
  "list-status",
]);

interface FakeWorkspace {
  id: string;
  name: string;
  description?: string;
  statuses: Map<string, string>;
}

/**
 * Stands in for the cmux 2.0 CLI: it rejects pre-2.0 command names the way
 * cmux 2.0 does and keeps workspaces and statuses in memory.
 */
class FakeCmux2 {
  public readonly workspaces: FakeWorkspace[] = [];
  public readonly calls: string[][] = [];
  public failDescriptionUpdate = false;
  public failClose = false;
  public onDescriptionUpdate: (() => void) | undefined;
  private nextId = 1;

  public run(arguments_: readonly string[]): string {
    this.calls.push([...arguments_]);
    const words = arguments_.filter((word) => word !== "--json");
    const [scope, ...rest] = words;
    if (scope !== undefined && LEGACY_COMMANDS.has(scope)) {
      throw new Error(`Command failed: cmux ${arguments_.join(" ")}\nExit status: 2`, {
        cause: {
          stderr: Buffer.from(
            `{"code":"usage.invalid","message":"unknown resource scope \\"${scope}\\"."}`,
          ),
        },
      });
    }
    if (scope !== "workspace") {
      throw new Error(`fake cmux: unexpected command ${words.join(" ")}`);
    }
    return this.runWorkspace(rest);
  }

  private runWorkspace(words: readonly string[]): string {
    const [first, ...rest] = words;
    if (first === "list") {
      return JSON.stringify(
        this.workspaces.map((ws) => ({
          id: ws.id,
          name: ws.name,
          extra: ws.description === undefined ? { key: "k" } : { description: ws.description },
        })),
      );
    }
    if (first === "create") {
      const id = `ws_${this.nextId}`;
      this.nextId += 1;
      this.workspaces.push({ id, name: flagValue(rest, "--name"), statuses: new Map() });
      return JSON.stringify({ revision: "1", value: { kind: "terminal", workspace_id: id } });
    }
    const workspace = this.workspaces.find((ws) => ws.id === first);
    if (workspace === undefined) {
      throw new Error(`Command failed: cmux workspace ${first}\nno workspace matches "${first}"`);
    }
    return this.runOnWorkspace(workspace, rest);
  }

  private runOnWorkspace(workspace: FakeWorkspace, words: readonly string[]): string {
    const [verb, ...rest] = words;
    if (verb === "close") {
      if (this.failClose) {
        throw new Error("Command failed: cmux workspace close\nclose refused");
      }
      this.workspaces.splice(this.workspaces.indexOf(workspace), 1);
      return "";
    }
    if (verb === "update") {
      this.onDescriptionUpdate?.();
      if (this.failDescriptionUpdate) {
        throw new Error("Command failed: cmux workspace update\nupdate refused");
      }
      workspace.description = flagValue(rest, "--description");
      return "";
    }
    const [action, key = "", text = ""] = rest;
    if (verb === "status" && action === "set") {
      workspace.statuses.set(key, text);
      return "";
    }
    if (verb === "status" && action === "clear") {
      workspace.statuses.delete(key);
      return "";
    }
    if (verb === "status" && action === "list") {
      const entries = [...workspace.statuses].map(([entryKey, entryText]) => ({
        key: entryKey,
        text: entryText,
        icon: null,
        color: null,
      }));
      return JSON.stringify([{ entries, workspace_id: workspace.id, log_count: 0 }]);
    }
    throw new Error(`fake cmux: unexpected workspace command ${words.join(" ")}`);
  }
}

function flagValue(words: readonly string[], flag: string): string {
  const value = words[words.indexOf(flag) + 1];
  if (value === undefined) {
    throw new Error(`fake cmux: missing ${flag}`);
  }
  return value;
}

describe("cmux adapter on the cmux 2.0 CLI", () => {
  let cmux: FakeCmux2;

  beforeEach(() => {
    cmux = new FakeCmux2();
    // Like runCommandAsync, refuse to start a command whose signal already aborted.
    runCommandMock.mockImplementation(async (_command, arguments_, options) => {
      if (options?.signal?.aborted === true) {
        throw new Error(
          `Command failed: cmux ${arguments_.join(" ")}\nCommand aborted before start`,
        );
      }
      return cmux.run(arguments_);
    });
  });

  afterEach(() => {
    vi.resetAllMocks();
    resetCmuxDialect();
  });

  it("creates the workspace, stamps the task marker and paints its statuses", async () => {
    await cmuxAdapter.open({
      name: "TEAM-1",
      displayName: "Fix the login bug",
      url: "https://linear.app/acme/issue/TEAM-1",
      cwd: "/work/repo-a-TEAM-1",
      command: "exec claude",
      status: { text: "claude", icon: "bolt", color: "#fff" },
    });

    expect(cmux.calls).toContainEqual([
      "--json",
      "workspace",
      "create",
      "--name",
      "Fix the login bug",
      "--cwd",
      "/work/repo-a-TEAM-1",
      "--shell",
      "exec claude",
    ]);
    expect(cmux.calls).toContainEqual([
      "workspace",
      "ws_1",
      "status",
      "set",
      "agent",
      "claude",
      "--icon",
      "bolt",
      "--color",
      "#fff",
    ]);
    expect(cmux.workspaces).toStrictEqual([
      {
        id: "ws_1",
        name: "Fix the login bug",
        description: "groundcrew:TEAM-1",
        statuses: new Map([
          ["task", "[Linear ↗](https://linear.app/acme/issue/TEAM-1)"],
          ["agent", "claude"],
          ["crew_ticket", "TEAM-1"],
        ]),
      },
    ]);
  });

  it("tries the legacy command only once per process", async () => {
    await cmuxAdapter.open({ name: "TEAM-1", cwd: "/work/repo-a-TEAM-1", command: "x" });

    const rejectedLegacyCalls = cmux.calls.filter(([first, second]) =>
      [first, second].some((word) => word !== undefined && LEGACY_COMMANDS.has(word)),
    );

    expect(rejectedLegacyCalls).toStrictEqual([
      expect.arrayContaining(["new-workspace"]) as unknown as string[],
    ]);
  });

  it("closes the new workspace and fails the launch when the task marker cannot be stamped", async () => {
    cmux.failDescriptionUpdate = true;

    await expect(
      cmuxAdapter.open({ name: "TEAM-1", displayName: "Title", cwd: "/work", command: "x" }),
    ).rejects.toThrow("update refused");
    expect(cmux.workspaces).toStrictEqual([]);
  });

  it("still closes the unmarked workspace when shutdown aborts the launch during the stamp", async () => {
    const controller = new AbortController();
    cmux.failDescriptionUpdate = true;
    cmux.onDescriptionUpdate = () => {
      controller.abort();
    };

    await expect(
      cmuxAdapter.open(
        { name: "TEAM-1", displayName: "Title", cwd: "/work", command: "x" },
        controller.signal,
      ),
    ).rejects.toThrow("update refused");
    expect(cmux.workspaces).toStrictEqual([]);
  });

  it("logs a manual-close hint when the unmarked workspace cannot be closed either", async () => {
    cmux.failDescriptionUpdate = true;
    cmux.failClose = true;

    await expect(
      cmuxAdapter.open({ name: "TEAM-1", displayName: "Title", cwd: "/work", command: "x" }),
    ).rejects.toThrow("update refused");
    expect(logMock).toHaveBeenCalledWith(
      expect.stringContaining("ws_1 for TEAM-1 has no task marker"),
    );
  });

  it("finds workspaces by the task marker kept under extra.description", async () => {
    cmux.workspaces.push(
      {
        id: "ws_a",
        name: "Renamed by the user",
        description: "groundcrew:TEAM-1",
        statuses: new Map(),
      },
      { id: "ws_b", name: "Home", statuses: new Map() },
    );

    await expect(listCmuxWorkspaceSummaries()).resolves.toStrictEqual([
      { id: "ws_a", taskId: "TEAM-1", title: "Renamed by the user", currentDirectory: undefined },
      { id: "ws_b", taskId: "Home", title: "Home", currentDirectory: undefined },
    ]);
  });

  it("closes the workspace that carries the task marker", async () => {
    await cmuxAdapter.open({ name: "TEAM-1", displayName: "Title", cwd: "/work", command: "x" });

    await expect(cmuxAdapter.close("TEAM-1")).resolves.toStrictEqual({ kind: "closed" });
    expect(cmux.workspaces).toStrictEqual([]);
    await expect(cmuxAdapter.close("TEAM-1")).resolves.toStrictEqual({ kind: "missing" });
  });

  it("reads, sets and clears sidebar status fields, keeping values with spaces whole", async () => {
    cmux.workspaces.push({ id: "ws_a", name: "TEAM-1", statuses: new Map() });

    await writeCmuxStatus("ws_a", { key: "crew_stage", priority: -12, value: "peer review" });
    await writeCmuxStatus("ws_a", { key: "crew_ticket", priority: -11, value: "TEAM-1" });
    await writeCmuxStatus("ws_a", { key: "crew_ticket", priority: -11, value: "" });

    await expect(readCmuxStatus("ws_a")).resolves.toStrictEqual(
      new Map([["crew_stage", "peer review"]]),
    );
  });
});
