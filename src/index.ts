import { executionReply } from "./tool-summary.ts";
import { livePathBase } from "./transcript/rows.ts";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { attachTranscriptPresentation, UnsupportedTranscriptContainerError, type PresentationAttachment, type PresentationOptions } from "./wiring.ts";
import { ToolNavigation, navigationComponent } from "./navigation.ts";
import { intentGuideline, isRecord, type IntentPolicy } from "./intent.ts";
import { INTENT_ENTRY, IntentTransport } from "./intent-transport.ts";
import { groupingPolicy } from "./grouping-policy.ts";
import { selectedProfile, singleProfileSettings, SettingsFile, type Settings, type SettingsDocument } from "./settings.ts";
import { editSettings } from "./settings-ui.ts";
import { compactShell } from "./shell-session-summary.ts";
import { resolveAppearance, resolveNoticeTitleColors, resolveWorkingIndicator, WORKING_INDICATORS, type WorkingIndicator } from "./transcript-appearance.ts";
import { CodemodeRuntime } from "./codemode/pi.ts";
import { CodemodePresentation } from "./codemode/view.ts";
import { CompactionRuntime } from "./compaction/pi.ts";
import { paintNoticeTitle } from "./notices/title.ts";
import { observeNativeMode, NativeModeCleanupError, type NativeModeObservation } from "./native-mode.ts";
import { observeReading } from "./transcript/reading.ts";

// Pi reloads the entry point but can reuse a JSON import from the previous installation.
const packageMetadata: unknown = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
if (!isRecord(packageMetadata) || typeof packageMetadata.version !== "string" || !packageMetadata.version)
  throw new Error("Missing pi-transcript-ui package version");
export const TRANSCRIPT_UI_VERSION = packageMetadata.version;

const WIDGET_KEY = "pi-transcript-ui-attachment";
const INTENT_PROMPT_SECTION = "pi_transcript_ui_intent";
const NATIVE_HOST_NOTICE = "Transcript UI cannot attach to this host's transcript; original tool display is unchanged.";
const SETTINGS_NOTICE = Symbol.for("pi-transcript-ui.settings-save-notice.v1");

interface SettingsNotice {
  readonly message: string;
  readonly level: "info" | "warning" | "error";
}

interface PendingSettingsWrite {
  readonly result: Promise<SettingsDocument>;
  readonly admission: { replacing: boolean };
}

// Pi creates a fresh extension on replacement, but retains the window's TUI.
const noticeScope = globalThis as typeof globalThis & {[SETTINGS_NOTICE]?: WeakMap<TUI, SettingsNotice>};
const settingsNotices = noticeScope[SETTINGS_NOTICE] ??= new WeakMap<TUI, SettingsNotice>();

function notify(ctx: ExtensionContext, message: string, level: "info" | "warning" | "error"): void {
  if (ctx.hasUI) ctx.ui.notify(message, level);
  else process.stderr.write(`transcript-ui: ${message}\n`);
}

function applyWorkingIndicator(ctx: ExtensionContext, indicator: WorkingIndicator, previous: WorkingIndicator = "pi"): void {
  if (indicator === previous || ctx.mode !== "tui" || typeof ctx.ui.setWorkingIndicator !== "function") return;
  const options = WORKING_INDICATORS[indicator];
  try {
    ctx.ui.setWorkingIndicator(options && {...options, frames: [...options.frames]});
  } catch (error) {
    notify(ctx, `Could not change working indicator: ${String(error)}`, "warning");
  }
}

export default function transcriptUi(pi: ExtensionAPI): void {
  const autoShell = compactShell(process.env["SHELL"]);
  const file = new SettingsFile(process.env["PI_TRANSCRIPT_UI_SETTINGS"] ?? join(getAgentDir(), "extensions", "pi-transcript-ui", "settings.json"));
  let reportPersistenceError: (error: unknown) => void = (error) => { process.stderr.write(`transcript-ui intent was not persisted: ${String(error)}\n`); };
  const intents = new IntentTransport((records) => pi.appendEntry(INTENT_ENTRY, records), (error) => { reportPersistenceError(error); });
  let runningProfile = selectedProfile(singleProfileSettings());
  let runPurpose: IntentPolicy | undefined;
  let settingsSession: symbol | undefined;
  let editorSession: symbol | undefined;
  let settingsWrite: PendingSettingsWrite | undefined;
  let settingsWindow: TUI | undefined;
  let retiringSession: Promise<void> | undefined;
  const codemode = new CodemodeRuntime(pi, () => runningProfile.settings.display.codemode);
  const codemodePresentation = new CodemodePresentation(codemode);
  let nativeObservation: NativeModeObservation | undefined;
  let reading: ReturnType<typeof observeReading>;
  const outputPad = () => {
    const mode = nativeObservation?.mode;
    return isRecord(mode) && typeof mode.outputPad === "number" ? mode.outputPad : undefined;
  };
  let nativeFailure: unknown;
  let pendingDiscoveryCleanup: (() => void) | undefined;
  let nativeContext: ExtensionContext | undefined;
  const compaction = new CompactionRuntime((kind, title) =>
    paintNoticeTitle(nativeContext?.ui.theme, resolveNoticeTitleColors(runningProfile.settings.display)[kind], title),
    () => resolveAppearance(runningProfile.settings.display).layout.blockSpacing, () => detach);
  let detach: PresentationAttachment | undefined;
  let closeNavigator: (() => void) | undefined;
  let reconfigure: (() => void) | undefined;
  let live = false;
  let toolAttachmentFailure: "unsupported" | "error" | undefined;
  const warned = new Set<string>();
  const navigate = async (ctx: ExtensionContext): Promise<void> => {
    if (ctx.mode !== "tui" || closeNavigator) return;
    if (toolAttachmentFailure === "unsupported") { notify(ctx, NATIVE_HOST_NOTICE, "info"); return; }
    if (!detach) { notify(ctx, "Tool presentation is not attached", "warning"); return; }
    const attachment = detach;
    const navigation = new ToolNavigation(attachment.targets);
    let close: (() => void) | undefined;
    try {
      await ctx.ui.custom<void>((_tui, _theme, keybindings, done) => {
        closeNavigator = close = () => {
          if (closeNavigator !== close) return;
          closeNavigator = undefined;
          attachment.menuRendered(true);
          done();
        };
        return navigationComponent(navigation, {
          close, current: () => closeNavigator === close && attachment === detach,
          input: attachment.delivered, requestRender: attachment.requestRender, menuRendered: attachment.menuRendered,
          isBulkToggle: (data) => keybindings.matches(data, "app.tools.expand"),
          toggleAll: () => ctx.ui.setToolsExpanded(!ctx.ui.getToolsExpanded()),
        });
      });
    } finally {
      if (closeNavigator === close) { attachment.menuRendered(true); closeNavigator = undefined; }
    }
  };
  const reportNativeFailure = (error: unknown): void => {
    nativeFailure = error;
    if (error instanceof NativeModeCleanupError) pendingDiscoveryCleanup = error.retryCleanup;
    if (!nativeContext || nativeContext.mode !== "tui") return;
    const message = `Native transcript presentation kept its existing display: ${String(error)}`;
    if (!warned.has(message)) { warned.add(message); notify(nativeContext, message, "warning"); }
  };
  const stopNative = (): void => {
    const failures: unknown[] = [];
    reading?.dispose();
    reading = undefined;
    try { compaction.dispose(); } catch (error) { failures.push(error); }
    try { nativeObservation?.dispose(); nativeObservation = undefined; } catch (error) { failures.push(error); }
    try { pendingDiscoveryCleanup?.(); pendingDiscoveryCleanup = undefined; } catch (error) { failures.push(error); }
    if (failures.length) reportNativeFailure(new AggregateError(failures, "Native transcript cleanup is incomplete"));
  };
  const retireToolPresentation = (): void => {
    reading?.reset();
    try { closeNavigator?.(); }
    finally {
      const old = detach;
      detach = undefined;
      old?.();
    }
  };
  const stopCodePresentation = (): void => {
    try { codemodePresentation.dispose(); } finally { codemode.shutdown(); }
  };
  // Pi-Bolt prints the exit transcript before it emits session_shutdown.
  const hostIsQuitting = (mode: unknown): boolean => isRecord(mode) && mode.isShuttingDown === true;
  pi.registerShortcut("ctrl+shift+o", { description: "Navigate tool groups and members", handler: navigate });
  pi.on("session_start", async (_event, ctx) => {
    if (retiringSession) {
      await retiringSession;
      retiringSession = undefined;
    }
    settingsSession = Symbol();
    runPurpose = undefined;
    nativeContext = ctx;
    live = false;
    reconfigure = undefined;
    retireToolPresentation();
    codemodePresentation.dispose(); codemode.stop();
    toolAttachmentFailure = undefined;
    reportPersistenceError = (error) => {
      notify(ctx, `Transcript intent was not saved: ${String(error)}`, "error");
    };
    if (settingsWrite?.admission.replacing) await settingsWrite.result.catch(() => {});
    try { runningProfile = selectedProfile((await file.load()).document); }
    catch (error) { notify(ctx, `Settings not loaded: ${String(error)}`, "error"); }
    intents.restore();
    codemode.start(ctx);
    if (ctx.mode !== "tui") { stopNative(); return; }
    applyWorkingIndicator(ctx, resolveWorkingIndicator(runningProfile.settings.display));
    if (nativeObservation?.error) reportNativeFailure(nativeObservation.error);
    else if (nativeFailure) reportNativeFailure(nativeFailure);
    live = true;
    ctx.ui.setWidget(WIDGET_KEY, (tui) => {
      settingsWindow = tui;
      codemode.setRoot(tui);
      reconfigure = () => {
        if (!live) { retireToolPresentation(); return; }
        if (hostIsQuitting(nativeObservation?.mode)) return;
        try {
          compaction.useNativeDraw(false);
          closeNavigator?.();
          if (toolAttachmentFailure) { codemode.start(ctx); codemode.captureMode(nativeObservation?.mode); codemode.setRoot(tui); }
          const {settings} = runningProfile;
          const missingShell = settings.display.missingShell ?? autoShell;
          const options: PresentationOptions = {
            getTheme: () => ctx.ui.theme, requestRender: () => tui.requestRender(), grouping: groupingPolicy(settings.grouping), displayLimits: settings.display,
            missingShell: missingShell === "none" ? undefined : missingShell,
            appearance: resolveAppearance(settings.display), outputPad,
            onClear: () => reading?.reset(),
            codemode: codemodePresentation,
            showCodeSections: settings.display.showCodeSections,
            calls: intents.calls, intentPolicy: settings.intent,
            onUnsupported: (name, error) => ctx.ui.notify(`transcript-ui kept ${name} native: ${String(error)}`, "warning"),
            onCleanupIncomplete: (source, failure) => {
              const context = source.kind === "tool" ? source.toolName : "attachment";
              const first = failure.failures[0]!;
              const issueCount = failure.failures.length;
              ctx.ui.notify(`transcript-ui cleanup incomplete (${context}, ${issueCount} issue${issueCount === 1 ? "" : "s"}): ${first.slot}: ${String(first.error)}`, "error");
            },
          };
          detach = detach ? detach.replace(options) : attachTranscriptPresentation(tui, options);
          toolAttachmentFailure = undefined;
          tui.requestRender();
        } catch (error) {
          toolAttachmentFailure = error instanceof UnsupportedTranscriptContainerError ? "unsupported" : "error";
          retireToolPresentation();
          compaction.useNativeDraw(true);
          stopCodePresentation();
          if (toolAttachmentFailure === "error") {
            ctx.ui.notify(`transcript-ui tool presentation attachment failed: ${String(error)}`, "error");
            return;
          }
          if (!warned.has(NATIVE_HOST_NOTICE)) {
            warned.add(NATIVE_HOST_NOTICE);
            notify(ctx, NATIVE_HOST_NOTICE, "info");
          }
        }
      };
      if (live && !detach) reconfigure();
      const notice = settingsNotices.get(tui);
      if (notice) {
        settingsNotices.delete(tui);
        notify(ctx, notice.message, notice.level);
      }
      return { render: () => [], invalidate: () => {} };
    });
  });
  pi.on("session_compact", () => detach?.orderChanged());
  pi.on("session_tree", () => {
    detach?.orderChanged();
    reading?.reset();
    intents.restore();
  });
  pi.on("session_shutdown", async (event, ctx) => {
    if (retiringSession) return retiringSession;

    settingsSession = undefined;
    runPurpose = undefined;
    live = false;
    const write = settingsWrite, window = settingsWindow;
    settingsWrite = undefined;
    settingsWindow = undefined;
    const publish = (notice: SettingsNotice) => {
      if (window && event.reason !== "quit") settingsNotices.set(window, notice);
      else notify(ctx, notice.message, notice.level);
    };
    const submitted = write?.admission.replacing ? write.result : undefined;
    // Overlapping replacements must join the same retirement before any of them can load settings.
    const retirement = retiringSession = submitted ? submitted.then(
      () => publish({message: "Transcript UI settings saved.", level: "info"}),
      error => publish({message: `Settings unchanged: ${String(error)}`, level: "error"}),
    ) : Promise.resolve();

    try {
      const failures: unknown[] = [];
      for (const cleanup of [
        () => codemode.shutdown(), retireToolPresentation, stopNative,
        () => { reconfigure = undefined; },
        () => codemodePresentation.dispose(),
        () => { if (ctx.mode === "tui") ctx.ui.setWidget(WIDGET_KEY, undefined); },
      ]) try { cleanup(); } catch (error) { failures.push(error); }
      if (failures.length) notify(ctx, `Transcript cleanup incomplete: ${String(failures[0])}`, "error");
      if (write && !submitted) {
        publish({message: "Settings not saved: the session changed before the file was replaced.", level: "warning"});
      }
    } finally {
      await retirement;
    }
  });
  pi.on("before_agent_start", (event) => {
    intents.resetRun();
    const purpose = runPurpose = {...runningProfile.settings.intent};
    const options = event.systemPromptOptions;
    if (options && "sections" in options && isRecord(options.sections)) {
      if (purpose.enabled) options.sections[INTENT_PROMPT_SECTION] = intentGuideline(purpose.language);
      else delete options.sections[INTENT_PROMPT_SECTION];
      return;
    }

    if (purpose.enabled) return {
      systemPrompt: `${event.systemPrompt}\n\n${intentGuideline(purpose.language)}`,
    };
  });
  pi.on("before_provider_request", (event, ctx) => {
    const active = new Set(pi.getActiveTools());
    return intents.preparePayload(event.payload, pi.getAllTools().filter((tool) => active.has(tool.name)), runPurpose ?? runningProfile.settings.intent, (message) => {
      if (warned.has(message)) return;
      warned.add(message);
      notify(ctx, message, "warning");
    });
  });
  pi.on("agent_settled", () => { runPurpose = undefined; intents.resetRun(); });
  pi.on("message_start", ({message}, ctx) => {
    detach?.delivered();
    if (message.role === "assistant") intents.start(message, pi.getAllTools(), livePathBase(ctx?.cwd));
  });
  pi.on("message_update", ({message, assistantMessageEvent}) => {
    if (message.role === "assistant") { detach?.delivered(); intents.calls.update(message, assistantMessageEvent); }
  });
  pi.on("tool_execution_start", event => { detach?.delivered(); intents.calls.execution(event); });
  pi.on("tool_execution_update", event => { detach?.delivered(); intents.calls.execution(event); });
  pi.on("tool_execution_end", event => {
    detach?.delivered();
    if (intents.calls.awaitingExecution) intents.calls.execution(event,
      executionReply(event.result, event.isError, event.durationMs));
  });
  pi.on("turn_end", () => intents.calls.closeTurn());
  pi.on("message_end", (event) => {
    detach?.delivered();
    const message = intents.prepareMessage(event.message);
    return message === event.message ? undefined : { message: message as typeof event.message };
  });
  const openSettings = async (ctx: ExtensionContext): Promise<void> => {
    const session = settingsSession;
    if (!session || editorSession === session || settingsWrite || !ctx.hasUI) return;
    editorSession = session;
    const isCurrent = () => session === settingsSession;
    try {
      const loaded = await file.load();
      if (!isCurrent()) return;
      const change = await editSettings(ctx.ui, loaded.document, runningProfile, ctx.mode === "tui", autoShell);
      if (!change || !isCurrent()) return;

      const admission = {replacing: false};
      const result = file.save(change.document, loaded.original, phase => {
        if (!isCurrent()) return false;
        if (phase === "replace") admission.replacing = true;
        return true;
      });
      const write = {result, admission};
      settingsWrite = write;
      let committed: SettingsDocument;
      try { committed = await result; }
      finally { if (settingsWrite === write) settingsWrite = undefined; }
      if (!isCurrent()) return;

      try {
        if (change.applyProfileId !== undefined) {
          const profile = committed.profiles.find(profile => profile.id === change.applyProfileId)!;
          const previous = runningProfile.settings;
          const updated = profile.settings;
          const withoutAppearance = ({display: {messageAppearance, toolRowStyle, toolCaptionFormat, toolFailureEmphasis, workingIndicator,
            noticeTitleColor, compactionTitleColor, userMessageBackground, userMessagePadding, blockSpacing,
            toolOutputSpacing, ...display}, ...other}: Settings) =>
            ({...other, display});
          const prior = resolveAppearance(previous.display);
          const appearance = resolveAppearance(updated.display);
          const inPlace = !!detach && isDeepStrictEqual(withoutAppearance(previous), withoutAppearance(updated));
          const apply = () => {
            runningProfile = profile;
            applyWorkingIndicator(ctx, resolveWorkingIndicator(updated.display), resolveWorkingIndicator(previous.display));
            if (detach && inPlace) detach.setAppearance(appearance);
            else reconfigure?.();
          };
          if (reading && detach) reading.apply(prior, appearance, apply);
          else apply();

          const nativeSpacingChanged = !detach && prior.layout.blockSpacing !== appearance.layout.blockSpacing;
          if (nativeSpacingChanged || !isDeepStrictEqual(resolveNoticeTitleColors(previous.display), resolveNoticeTitleColors(updated.display)))
            settingsWindow?.requestRender();
        } else {
          const saved = committed.profiles.find(profile => profile.id === runningProfile.id);
          if (saved) runningProfile = {...runningProfile, name: saved.name};
        }
        ctx.ui.notify(`Transcript UI settings saved: ${runningProfile.name}`, "info");
      } catch (error) { ctx.ui.notify(`Settings saved, but this window could not refresh: ${String(error)}`, "error"); }
    } catch (error) {
      if (isCurrent()) ctx.ui.notify(`Settings unchanged: ${String(error)}`, "error");
    } finally {
      if (editorSession === session) editorSession = undefined;
    }
  };
  const showHelp = (ctx: ExtensionContext): void => {
    notify(ctx, [
      `pi-transcript-ui ${TRANSCRIPT_UI_VERSION}`,
      ...subcommands.map(command => `/transcript-ui ${command.name} — ${command.description}`),
    ].join("\n"), "info");
  };
  const subcommands = [
    { name: "settings", description: "Edit settings (Save applies immediately).", handler: openSettings },
    { name: "tools", description: "Navigate tool groups and members (Ctrl+Shift+O).", handler: navigate },
    { name: "help", description: "Show command help.", handler: showHelp },
  ];
  const commandHandler = async (args: string, ctx: ExtensionContext): Promise<void> => {
    const name = args.trim() || "help";
    const command = subcommands.find(command => command.name === name);
    if (!command) {
      notify(ctx, `Usage: /transcript-ui <${subcommands.map(command => command.name).join("|")}>`, "warning");
      return;
    }
    await command.handler(ctx);
  };
  pi.registerCommand("transcript-ui", {
    description: "Transcript settings and tool navigation.",
    getArgumentCompletions: (prefix) => {
      const matches = subcommands.filter(command => command.name.startsWith(prefix.trimStart()));
      return matches.length ? matches.map(command => ({ value: command.name, label: command.name, description: command.description })) : null;
    },
    handler: commandHandler,
  });
  const marker = process.env["PI_TRANSCRIPT_UI_LOAD_MARKER"];
  if (marker) {
    try { appendFileSync(marker, `loaded ${TRANSCRIPT_UI_VERSION} ${Date.now()}\n`); }
    catch { /* optional diagnostic */ }
  }

  try {
    nativeObservation = observeNativeMode(pi, commandHandler, (mode, original, args) => {
      if (hostIsQuitting(mode)) return undefined;
      codemode.captureMode(mode);
      try { reading = observeReading(mode, reportNativeFailure, run => detach ? detach.bulk(run) : run()); } catch (error) { reportNativeFailure(error); }
      let attachment;
      try { attachment = compaction.attach(mode); } catch (error) { reportNativeFailure(error); }
      return attachment ? () => attachment.adoptSourceRender(args, () => Reflect.apply(original, mode, args)) : undefined;
    });
  } catch (error) { reportNativeFailure(error); }
}
