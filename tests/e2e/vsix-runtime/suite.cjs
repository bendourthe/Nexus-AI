const assert = require("node:assert/strict");
const { createRequire } = require("node:module");
const { readFile, realpath, writeFile } = require("node:fs/promises");
const { setTimeout: delay } = require("node:timers/promises");
const path = require("node:path");
const vscode = require("vscode");

const EXTENSION_ID = "nexus-coding.nexus-coding";
// Commands generated from the pre-rename container and views; executed for real.
const LEGACY_VIEW_IDS = [
  "workbench.view.extension.gemma-code-sidebar",
  "gemma-code.chatView.focus",
  "gemma-code.memoryPanel.focus",
  "gemma-code.traceDashboard.focus",
];
const LEGACY_IDS = [
  "gemma-code.ping",
  "gemma-code.newChat",
  "gemma-code.focusSidebar",
  "gemma-code.openSession",
  "gemma-code.detectGpu",
  "gemma-code.hooks.editPlanModeHook",
  ...LEGACY_VIEW_IDS,
];

function requiredEnvironment(name) {
  const value = process.env[name];
  assert.ok(value, `Missing required environment variable ${name}.`);
  return value;
}

function serializeError(error) {
  return error instanceof Error ? error.stack ?? error.message : String(error);
}

async function run() {
  const expectedExtensionPath = requiredEnvironment(
    "NEXUS_VSIX_SMOKE_EXTENSION_PATH",
  );
  const resultPath = requiredEnvironment("NEXUS_VSIX_SMOKE_RESULT_PATH");
  const expectedVSCodeVersion = requiredEnvironment(
    "NEXUS_VSIX_SMOKE_VSCODE_VERSION",
  );
  const expectedElectronVersion = requiredEnvironment(
    "NEXUS_VSIX_SMOKE_ELECTRON_VERSION",
  );
  const expectedNodeModuleVersion = requiredEnvironment(
    "NEXUS_VSIX_SMOKE_NODE_MODULE_VERSION",
  );
  const expectedExtensionVersion = requiredEnvironment(
    "NEXUS_VSIX_SMOKE_EXTENSION_VERSION",
  );
  const result = { success: false };

  try {
    assert.equal(vscode.version, expectedVSCodeVersion, "Unexpected VS Code version.");
    assert.equal(
      process.versions.electron,
      expectedElectronVersion,
      "Unexpected Electron version.",
    );
    assert.equal(
      process.versions.modules,
      expectedNodeModuleVersion,
      "Unexpected Node module ABI.",
    );

    const extension = vscode.extensions.getExtension(EXTENSION_ID);
    assert.ok(extension, `Extension ${EXTENSION_ID} is not installed.`);
    assert.equal(
      await realpath(extension.extensionPath),
      await realpath(expectedExtensionPath),
      "VS Code loaded a different extension directory.",
    );
    assert.equal(
      extension.packageJSON.version,
      expectedExtensionVersion,
      "Unexpected extension version.",
    );
    const extensionRequire = createRequire(
      path.join(extension.extensionPath, "package.json"),
    );
    const Database = extensionRequire("better-sqlite3");
    const database = new Database(":memory:");
    try {
      const row = database.prepare("SELECT 42 AS value").get();
      assert.equal(row.value, 42, "Packaged better-sqlite3 query failed.");
    } finally {
      database.close();
    }

    const api = await extension.activate();
    assert.equal(extension.isActive, true, "Nexus Code did not activate.");
    // v2.17.0 T066: the verifier can require the desktop proxy or the
    // standalone engine; in proxy mode the ping command must reach the app.
    const expectedMode = process.env.NEXUS_VSIX_SMOKE_EXPECT_MODE;
    if (expectedMode) {
      assert.equal(api?.mode, expectedMode, `Activation chose ${api?.mode}, not ${expectedMode}.`);
      if (expectedMode === "proxy") await vscode.commands.executeCommand("nexus.coding.ping");
    }
    result.mode = api?.mode ?? null;
    result.probedPath = api?.probedPath ?? null;
    await new Promise((resolve) => setTimeout(resolve, 2_000));

    const commands = await vscode.commands.getCommands(true);
    assert.ok(
      commands.includes("nexus.coding.newChat"),
      "Activated extension did not register nexus.coding.newChat.",
    );

    // Renamed identity: every contributed command and every pre-rename ID
    // (gemma-code 0.32.1 manifest) must be live in the installed extension.
    const contributed = extension.packageJSON.contributes.commands.map(
      (entry) => entry.command,
    );
    const unregistered = contributed.filter((id) => !commands.includes(id));
    assert.deepEqual(unregistered, [], "Contributed commands are not registered.");
    const legacyMissing = LEGACY_IDS.filter((id) => !commands.includes(id));
    assert.deepEqual(legacyMissing, [], "Pre-rename IDs are not forwarded.");
    for (const id of LEGACY_VIEW_IDS) {
      await vscode.commands.executeCommand(id);
      const launchLog = process.env.NEXUS_VSIX_SMOKE_LAUNCH_LOG;
      if (id === "gemma-code.chatView.focus" && launchLog) {
        // The sidebar lists sessions. The conversation panel sends the ready event.
        await vscode.commands.executeCommand("nexus.coding.newChat");
        const deadline = Date.now() + 65_000;
        let text = "";
        while (!text.endsWith("\n") && Date.now() < deadline) {
          await delay(100);
          try {
            text = await readFile(launchLog, "utf8");
          } catch (error) {
            if (error.code !== "ENOENT") throw error;
          }
        }
        assert.ok(text.endsWith("\n"), "No complete extension launch record.");
        const sample = JSON.parse(text);
        assert.equal(sample.channel, "extension");
        assert.equal(sample.build, extension.packageJSON.version);
        for (const name of ["ext.activate_start", "ext.activate_end", "ext.panel_ready"]) {
          assert.ok(Number.isSafeInteger(sample.milestones[name]) && sample.milestones[name] >= 0,
            sample.reasons[name] || "Invalid extension milestone: " + name);
        }
      }
    }

    Object.assign(result, {
      identity: {
        id: extension.id,
        main: extension.packageJSON.main,
        contributedCommands: contributed,
        legacyForwarded: LEGACY_IDS,
        legacyViewCommandsExecuted: LEGACY_VIEW_IDS,
      },
      success: true,
      extensionPath: extension.extensionPath,
      extensionVersion: extension.packageJSON.version,
      vscodeVersion: vscode.version,
      electronVersion: process.versions.electron,
      nodeModuleVersion: process.versions.modules,
    });
  } catch (error) {
    result.error = serializeError(error);
    throw error;
  } finally {
    await writeFile(resultPath, `${JSON.stringify(result, null, 2)}\n`, "utf8");
  }
}

module.exports = { run };
