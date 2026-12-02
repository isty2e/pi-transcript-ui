import { selectedProfile, singleProfileSettings, type Settings, type SettingsFile } from "../../src/settings.js";
import { editSettings } from "../../src/settings-ui.js";

export async function loadSelectedSettings(file: SettingsFile) {
  const {document, original} = await file.load();
  return {settings: selectedProfile(document).settings, original};
}

export function saveSingleSettings(file: SettingsFile, settings: Settings, original: string | undefined) {
  return file.save(singleProfileSettings(settings), original);
}

export async function editSingleProfile(ui: Parameters<typeof editSettings>[0], file: SettingsFile): Promise<Settings | undefined> {
  const {document, original} = await file.load();
  const edit = await editSettings(ui, document, selectedProfile(document));
  if (edit) return selectedProfile(await file.save(edit.document, original)).settings;
}
