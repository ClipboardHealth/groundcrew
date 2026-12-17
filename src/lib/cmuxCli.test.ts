import { isCmuxUnknownResourceScope, resetCmuxDialect, runCmux } from "./cmuxCli.ts";
import type { RunCommandOptions } from "./commandRunner.ts";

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

const INVOCATION = {
  legacy: ["close-workspace", "--workspace", "ws_1"],
  resource: ["workspace", "ws_1", "close"],
};

const UNKNOWN_SCOPE = new Error(
  'Command failed: cmux close-workspace\nStderr:\n{"message":"unknown resource scope \\"close-workspace\\""}',
);

describe(runCmux, () => {
  afterEach(() => {
    vi.resetAllMocks();
    resetCmuxDialect();
  });

  it("runs the legacy command when cmux accepts it", async () => {
    runCommandMock.mockResolvedValue("ok");

    await expect(runCmux(INVOCATION)).resolves.toStrictEqual({ dialect: "legacy", output: "ok" });
    expect(runCommandMock).toHaveBeenCalledTimes(1);
  });

  it("falls back to the resource command when cmux rejects the legacy name", async () => {
    runCommandMock.mockRejectedValueOnce(UNKNOWN_SCOPE).mockResolvedValueOnce("closed");

    await expect(runCmux(INVOCATION)).resolves.toStrictEqual({
      dialect: "resource",
      output: "closed",
    });
    expect(runCommandMock).toHaveBeenLastCalledWith("cmux", ["workspace", "ws_1", "close"]);
  });

  it("goes straight to the resource command once cmux has rejected a legacy name", async () => {
    runCommandMock.mockRejectedValueOnce(UNKNOWN_SCOPE).mockResolvedValue("");
    await runCmux(INVOCATION);
    runCommandMock.mockClear();

    await runCmux(INVOCATION);

    expect(runCommandMock.mock.calls).toStrictEqual([["cmux", ["workspace", "ws_1", "close"]]]);
  });

  it("rethrows other legacy failures without trying the resource command", async () => {
    runCommandMock.mockRejectedValue(new Error("spawn cmux ENOENT"));

    await expect(runCmux(INVOCATION)).rejects.toThrow("ENOENT");
    expect(runCommandMock).toHaveBeenCalledTimes(1);
  });

  it("forwards the abort signal", async () => {
    runCommandMock.mockResolvedValue("");
    const { signal } = new AbortController();

    await runCmux(INVOCATION, signal);

    expect(runCommandMock).toHaveBeenCalledWith("cmux", INVOCATION.legacy, { signal });
  });
});

describe(isCmuxUnknownResourceScope, () => {
  it("recognizes cmux 2.0's rejection of a removed command", () => {
    expect(isCmuxUnknownResourceScope(new Error('cmux: unknown resource scope "hooks".'))).toBe(
      true,
    );
  });

  it("ignores other failures", () => {
    expect(isCmuxUnknownResourceScope(new Error("no workspace matches"))).toBe(false);
  });
});
