// SPDX-License-Identifier: MIT
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const checkpoint = `
import { Constants } from "@/Constants";
import { Events } from "@/Events";
import { app } from "@/app";
import type { PublicPiskelController } from "@/controller/piskel/PublicPiskelController";
import type { Piskel } from "@/model/Piskel";
import { Descriptor } from "@/model/piskel/Descriptor";
import { Deserializer, type SerializedPiskel } from "@/utils/serialization/Deserializer";
import { Serializer } from "@/utils/serialization/Serializer";

type DesktopBridge = {
  connected: boolean;
  branchId: string;
  changed(): void;
  register(adapter: {
    save(): Promise<Uint8Array>;
    restore(bytes: Uint8Array): Promise<void>;
    label(): string;
  }): void;
};

declare global {
  var chronologDesktop: DesktopBridge | undefined;
}

type Checkpoint = {
  version: 1;
  frame: number;
  layer: number;
  project: SerializedPiskel;
  tool: string;
  primary: string;
  secondary: string;
  penSize: number;
};

export function branchKey(key: string): string {
  const branch = globalThis.chronologDesktop?.branchId;
  return branch ? "chronolog/" + encodeURIComponent(branch) + "/" + key : key;
}

function decodeCheckpoint(bytes: Uint8Array): Checkpoint {
  const checkpoint: Checkpoint = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  const project = checkpoint?.project;
  if (checkpoint?.version !== 1 || project?.modelVersion !== Constants.MODEL_VERSION ||
      !Array.isArray(project.piskel?.layers) || project.piskel.layers.length === 0 ||
      !Number.isInteger(checkpoint.frame) || checkpoint.frame < 0 ||
      !Number.isInteger(checkpoint.layer) || checkpoint.layer < 0 ||
      checkpoint.layer >= project.piskel.layers.length ||
      typeof checkpoint.primary !== "string" || typeof checkpoint.secondary !== "string" ||
      !app.penSizeService?.isPenSizeValid_(checkpoint.penSize) ||
      !app.toolController?.tools.some(tool => tool.toolId === checkpoint.tool)) {
    throw new Error("Invalid Piskel checkpoint");
  }
  return checkpoint;
}

async function loadProject(data: SerializedPiskel): Promise<Piskel> {
  let timer: number | undefined;
  try {
    return await new Promise<Piskel>((resolve, reject) => {
      timer = window.setTimeout(() => reject(new Error("Piskel checkpoint images did not decode")), 8000);
      Deserializer.deserialize(data, resolve, reject);
    });
  } finally {
    window.clearTimeout(timer);
  }
}

export function registerCheckpoint(controller: PublicPiskelController): void {
  const desktop = globalThis.chronologDesktop;
  if (!desktop?.connected) return;
  let restoring = false;
  const stable = () => !app.drawingController?.isClicked;
  const changed = () => {
    if (!restoring && stable()) desktop.changed();
  };
  $.subscribe(Events.PISKEL_SAVE_STATE, changed);
  $.subscribe(Events.PISKEL_RESET, changed);
  $.subscribe(Events.PISKEL_DESCRIPTOR_UPDATED, changed);
  $.subscribe(Events.FPS_CHANGED, changed);
  $.subscribe(Events.TOOL_RELEASED, changed);
  $.subscribe(Events.TOOL_SELECTED, changed);
  $.subscribe(Events.PRIMARY_COLOR_SELECTED, changed);
  $.subscribe(Events.SECONDARY_COLOR_SELECTED, changed);
  $.subscribe(Events.PEN_SIZE_CHANGED, changed);

  desktop.register({
    async save() {
      if (!stable()) throw new Error("Finish drawing before checkpointing Piskel");
      const project: SerializedPiskel = JSON.parse(Serializer.serialize(controller.getPiskel()));
      if (project.piskel.layers.some(layer => !JSON.parse(layer).chunks.length)) {
        throw new Error("Piskel could not encode all project frames");
      }
      const state: Checkpoint = {
        version: 1,
        frame: controller.getCurrentFrameIndex(),
        layer: controller.getCurrentLayerIndex(),
        project,
        tool: app.toolController?.currentSelectedTool?.toolId ?? "tool-pen",
        primary: app.selectedColorsService?.getPrimaryColor() ?? Constants.DEFAULT_PEN_COLOR,
        secondary: app.selectedColorsService?.getSecondaryColor() ?? Constants.TRANSPARENT_COLOR,
        penSize: app.penSizeService?.getPenSize() ?? 1
      };
      return new TextEncoder().encode(JSON.stringify(state));
    },
    async restore(bytes) {
      const state = decodeCheckpoint(bytes);
      restoring = true;
      try {
        const piskel = await loadProject(state.project);
        if (state.frame >= piskel.getLayerAt(state.layer).getFrames().length) {
          throw new Error("Invalid Piskel checkpoint frame");
        }
        const descriptor = state.project.piskel;
        piskel.setDescriptor(new Descriptor(descriptor.name ?? "", descriptor.description ?? ""));
        // Start the reopened document's undo stack at the restored project.
        if (app.historyService) {
          app.historyService.stateQueue = [];
          app.historyService.currentIndex = -1;
        }
        controller.setPiskel(piskel);
        controller.setCurrentFrameIndex(state.frame);
        controller.setCurrentLayerIndex(state.layer);
        $.publish(Events.SELECT_TOOL, [state.tool]);
        $.publish(Events.SELECT_PRIMARY_COLOR, [state.primary]);
        $.publish(Events.SELECT_SECONDARY_COLOR, [state.secondary]);
        app.penSizeService?.setPenSize(state.penSize);
      } finally {
        restoring = false;
      }
    },
    label: () => controller.getPiskel().getDescriptor().name || "Piskel"
  });
}
`

export async function supportCheckpoints(project) {
  const source = join(project, 'src', 'js')
  await writeFile(join(source, 'utils', 'DesktopCheckpoint.ts'), checkpoint)
  const modifications = [
    ['main', 'registerCheckpoint', [
      ['  function render(delta: number): void {', '  registerCheckpoint(piskelController);\n\n  function render(delta: number): void {'],
    ]],
    ['database/BackupDatabase', 'branchKey', [
      ['const DB_NAME = "PiskelSessionsDatabase";', 'const DB_NAME = branchKey("PiskelSessionsDatabase");'],
    ]],
    ['database/PiskelDatabase', 'branchKey', [
      ['const DB_NAME = "PiskelDatabase";', 'const DB_NAME = branchKey("PiskelDatabase");'],
    ]],
    ['database/migrate/MigrateLocalStorageToIndexedDb', 'branchKey', [
      ['removeItem("piskel." + key.name)', 'removeItem(branchKey("piskel." + key.name))'],
      ['removeItem("piskel.keys")', 'removeItem(branchKey("piskel.keys"))'],
    ]],
    ['service/storage/LocalStorageService', 'branchKey', [
      ['"piskel." + name', 'branchKey("piskel." + name)'],
      ['"piskel.keys"', 'branchKey("piskel.keys")'],
    ]],
    ['service/palette/PaletteService', 'branchKey', [
      ['"piskel.palettes"', 'branchKey("piskel.palettes")'],
    ]],
    ['utils/UserSettings', 'branchKey', [
      ['window.localStorage[key]', 'window.localStorage[branchKey(key)]'],
    ]],
  ]
  for (const [file, binding, replacements] of modifications) {
    const path = join(source, file + '.ts')
    let text = await readFile(path, 'utf8')
    for (const [original, replacement] of replacements) {
      if (!text.includes(original)) throw new Error('Piskel checkpoint integration changed in ' + file)
      text = text.replaceAll(original, replacement)
    }
    await writeFile(path, `import { ${binding} } from "@/utils/DesktopCheckpoint";\n` + text)
  }
}
