import type { IRunnerPlugin } from "@sourceacademy/conductor/runner";

import { fetchRunConfig } from "../conductor/runConfig";

/** A host that serves the given files, and answers nothing for the others as a host does. */
function hostWith(files: Record<string, string>): IRunnerPlugin {
  return {
    requestFile: (name: string) => Promise.resolve(files[name]),
  } as unknown as IRunnerPlugin;
}

describe("fetchRunConfig", () => {
  test("reads /__run_config__", async () => {
    const host = hostWith({ "/__run_config__": JSON.stringify({ breakpointLines: [2] }) });
    expect(await fetchRunConfig(host)).toEqual({ breakpointLines: [2] });
  });

  test("reads /__cse_config__ from a host that has not been renamed", async () => {
    const host = hostWith({ "/__cse_config__": JSON.stringify({ breakpointLines: [4] }) });
    expect(await fetchRunConfig(host)).toEqual({ breakpointLines: [4] });
  });

  test("prefers the new name when a host serves both", async () => {
    const host = hostWith({
      "/__run_config__": JSON.stringify({ stepLimit: 5 }),
      "/__cse_config__": JSON.stringify({ stepLimit: 9 }),
    });
    expect(await fetchRunConfig(host)).toEqual({ stepLimit: 5 });
  });

  test("is empty when there is no file, or it is not JSON", async () => {
    expect(await fetchRunConfig(hostWith({}))).toEqual({});
    expect(await fetchRunConfig(hostWith({ "/__run_config__": "not json" }))).toEqual({});
  });

  test.each([null, [], 3, true, "configuration"])(
    "rejects a non-object payload: %p",
    async value => {
      expect(await fetchRunConfig(hostWith({ "/__run_config__": JSON.stringify(value) }))).toEqual(
        {},
      );
    },
  );

  test.each(["5", -1, 1.5, null, {}, Number.MAX_SAFE_INTEGER + 1])(
    "ignores an invalid step limit while preserving valid breakpoints: %p",
    async stepLimit => {
      const host = hostWith({
        "/__run_config__": JSON.stringify({ stepLimit, breakpointLines: [2, 4] }),
      });
      expect(await fetchRunConfig(host)).toEqual({ breakpointLines: [2, 4] });
    },
  );

  test.each(["2", [0], [-1], [1.5], ["2"], null, {}, [Number.MAX_SAFE_INTEGER + 1]])(
    "ignores invalid breakpoint lines while preserving a valid step limit: %p",
    async breakpointLines => {
      const host = hostWith({
        "/__run_config__": JSON.stringify({ stepLimit: 0, breakpointLines }),
      });
      expect(await fetchRunConfig(host)).toEqual({ stepLimit: 0 });
    },
  );

  test("ignores unrecognized fields", async () => {
    const host = hostWith({ "/__run_config__": '{"stepLimit":5,"extra":true}' });
    expect(await fetchRunConfig(host)).toEqual({ stepLimit: 5 });
  });

  test("uses defaults if the host cannot serve configuration", async () => {
    const host = {
      requestFile: () => Promise.reject(new Error("offline")),
    } as unknown as IRunnerPlugin;
    expect(await fetchRunConfig(host)).toEqual({});
  });
});
