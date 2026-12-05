/**
 * v2.17.0 T086 (DF-54, DF-64, DF-71, DF-112): Settings > Data chooses export
 * and import files through the native dialog port. The port is the production
 * createNativeDialogPort; only the OS dialog and the native path check behind
 * it are fakes.
 */

import { describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import { DataSettings } from "../src/pages/settings/DataSettings";
import { createNativeDialogPort, type DialogKind, type NativeDialogBackend, type NativeDialogRequest } from "../src/lib/nativeDialogs";

function client() {
  return {
    categories: vi.fn(async () => []),
    export: vi.fn(async (input: { outPath?: string }) => ({ path: input.outPath ?? "", bytes: 1024, empty: [] })),
    importDryRun: vi.fn(async () => ({ applied: ["chats"], skipped: [] })),
    importApply: vi.fn(async () => ({ applied: ["chats"], backupPath: null })),
  };
}

/** A fake OS: each dialog waits until the test answers it. */
function fakeOs(normalize: (paths: readonly string[]) => unknown = (paths) => paths) {
  const opened: { request: NativeDialogRequest; kind: DialogKind; answer: (value: unknown) => void; fail: (error: Error) => void }[] = [];
  const backend: NativeDialogBackend = {
    choose: (request, kind) =>
      new Promise((resolve, reject) => {
        opened.push({ request, kind, answer: resolve, fail: reject });
      }),
    normalize: async (_kind, paths) => normalize(paths),
  };
  return { opened, port: createNativeDialogPort(backend) };
}

const EXPORT = "C:\\Users\\me\\Exports\\nexus.tar.gz";
const ARCHIVE = "C:\\Users\\me\\Downloads\\nexus-export.tar.gz";

describe("Settings > Data native dialogs (T086)", () => {
  it("saves to the Save As choice", async () => {
    const user = userEvent.setup();
    const os = fakeOs();
    const c = client();
    render(<DataSettings client={c} dialogs={os.port} />);
    await user.click(screen.getByTestId("data-export-choose"));
    await waitFor(() => expect(os.opened).toHaveLength(1));
    expect(os.opened[0]!.kind).toBe("save-file");
    expect(os.opened[0]!.request).toMatchObject({ capability: "data-export", extensions: ["gz"] });
    expect(os.opened[0]!.request.suggestedName).toMatch(/^nexus-export-.*\.tar\.gz$/);
    os.opened[0]!.answer(EXPORT);
    await waitFor(() => expect(screen.getByTestId("data-export-path")).toHaveValue(EXPORT));
    await user.click(screen.getByTestId("data-export"));
    await waitFor(() => expect(c.export).toHaveBeenCalledWith(expect.objectContaining({ outPath: EXPORT })));
  });

  it("asks where to save when the field holds only a file name", async () => {
    const user = userEvent.setup();
    const os = fakeOs();
    const c = client();
    render(<DataSettings client={c} dialogs={os.port} />);
    const suggested = (screen.getByTestId("data-export-path") as HTMLInputElement).value;
    await user.click(screen.getByTestId("data-export"));
    await waitFor(() => expect(os.opened).toHaveLength(1));
    expect(os.opened[0]!.request.suggestedName).toBe(suggested);
    expect(c.export).not.toHaveBeenCalled();
    os.opened[0]!.answer(EXPORT);
    await waitFor(() => expect(c.export).toHaveBeenCalledWith(expect.objectContaining({ outPath: EXPORT })));
    expect(screen.getByTestId("data-export-path")).toHaveValue(EXPORT);
  });

  it("changes nothing when the dialog is cancelled", async () => {
    const user = userEvent.setup();
    const os = fakeOs();
    const c = client();
    render(<DataSettings client={c} dialogs={os.port} />);
    const before = (screen.getByTestId("data-export-path") as HTMLInputElement).value;
    await user.click(screen.getByTestId("data-export"));
    await waitFor(() => expect(os.opened).toHaveLength(1));
    os.opened[0]!.answer(null);
    await waitFor(() => expect(screen.getByTestId("data-export")).not.toBeDisabled());
    expect(c.export).not.toHaveBeenCalled();
    expect(screen.getByTestId("data-export-path")).toHaveValue(before);
    expect(screen.queryByTestId("data-error")).toBeNull();
  });

  it("keeps the current path and explains when the native check refuses the target", async () => {
    const user = userEvent.setup();
    const os = fakeOs(() => {
      throw new Error("choose a regular file destination, not a link or folder");
    });
    const c = client();
    render(<DataSettings client={c} dialogs={os.port} />);
    await user.type(screen.getByTestId("data-import-path"), ARCHIVE);
    await user.click(screen.getByTestId("data-import-choose"));
    await waitFor(() => expect(os.opened).toHaveLength(1));
    os.opened[0]!.answer("C:\\Users\\me\\Downloads");
    expect(await screen.findByTestId("data-error")).toHaveTextContent("regular file destination");
    expect(screen.getByTestId("data-import-path")).toHaveValue(ARCHIVE);
  });

  it("reports unavailable dialogs instead of pretending a file was chosen", async () => {
    const user = userEvent.setup();
    const os = fakeOs();
    const c = client();
    render(<DataSettings client={c} dialogs={os.port} />);
    await user.click(screen.getByTestId("data-import-choose"));
    await waitFor(() => expect(os.opened).toHaveLength(1));
    os.opened[0]!.fail(new Error("plugin missing"));
    expect(await screen.findByTestId("data-error")).toHaveTextContent("Native file dialogs are unavailable");
    expect(screen.getByTestId("data-import-path")).toHaveValue("");
  });

  it("previews the archive chosen with Browse", async () => {
    const user = userEvent.setup();
    const os = fakeOs();
    const c = client();
    render(<DataSettings client={c} dialogs={os.port} />);
    await user.click(screen.getByTestId("data-import-choose"));
    await waitFor(() => expect(os.opened).toHaveLength(1));
    expect(os.opened[0]!.kind).toBe("open-file");
    expect(os.opened[0]!.request.suggestedName).toBeUndefined();
    os.opened[0]!.answer(ARCHIVE);
    await waitFor(() => expect(screen.getByTestId("data-import-path")).toHaveValue(ARCHIVE));
    await user.click(screen.getByTestId("data-import-preview"));
    await waitFor(() => expect(c.importDryRun).toHaveBeenCalledWith(ARCHIVE));
  });

  it("ignores the older answer when Browse is reopened quickly", async () => {
    const user = userEvent.setup();
    const os = fakeOs();
    const c = client();
    render(<DataSettings client={c} dialogs={os.port} />);
    await user.click(screen.getByTestId("data-import-choose"));
    await user.click(screen.getByTestId("data-import-choose"));
    await waitFor(() => expect(os.opened).toHaveLength(1));
    os.opened[0]!.answer("C:\\Users\\me\\old.tar.gz");
    // The second request superseded the first, so its dialog opens next and
    // the first answer is never applied.
    await waitFor(() => expect(os.opened).toHaveLength(2));
    expect(screen.getByTestId("data-import-path")).toHaveValue("");
    os.opened[1]!.answer(ARCHIVE);
    await waitFor(() => expect(screen.getByTestId("data-import-path")).toHaveValue(ARCHIVE));
  });

  it("refuses a relative archive path without calling the backend", async () => {
    const user = userEvent.setup();
    const os = fakeOs();
    const c = client();
    render(<DataSettings client={c} dialogs={os.port} />);
    await user.type(screen.getByTestId("data-import-path"), "nexus-export.tar.gz");
    await user.click(screen.getByTestId("data-import-preview"));
    expect(await screen.findByTestId("data-error")).toHaveTextContent("full path");
    expect(c.importDryRun).not.toHaveBeenCalled();
    expect(os.opened).toHaveLength(0);
  });
});
