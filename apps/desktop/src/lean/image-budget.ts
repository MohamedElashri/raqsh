import type { BinaryFileData, BinaryFiles } from "@excalidraw/excalidraw/types";
import imagePolicy from "../../../../crates/domain/scene-image-policy.json" with { type: "json" };

export { imagePolicy };

export class ImageBudget {
  private measured = new WeakMap<BinaryFileData, { data: string; pixels: number }>();
  private readonly inspect: (mime: string, data: string) => Promise<[number, number]>;

  constructor(inspect: (mime: string, data: string) => Promise<[number, number]>) {
    this.inspect = inspect;
  }

  async check(loaded: BinaryFiles, incoming: BinaryFiles) {
    const files = new Map(Object.entries(loaded));
    for (const [key, file] of Object.entries(incoming)) {
      if (key !== file?.id || !/^[a-zA-Z0-9_-]{1,128}$/.test(key) || key in Object.prototype || key === "prototype"
        || !imagePolicy.mimeTypes.includes(file.mimeType) || typeof file.dataURL !== "string") {
        throw new Error("This drawing contains an invalid image file.");
      }
      const current = files.get(key);
      if (current && (current.dataURL !== file.dataURL || current.mimeType !== file.mimeType)) {
        throw new Error("This image ID is already in use with different contents.");
      }
      if (!current) files.set(key, file);
    }
    let bytes = 0;
    for (const file of files.values()) bytes += file.dataURL.length;
    if (files.size > imagePolicy.maxSceneFiles || bytes > imagePolicy.maxSceneDataUrlBytes) {
      throw new Error("These images exceed the drawing's file size or count limit.");
    }
    let pixels = 0;
    for (const file of files.values()) {
      const { mimeType, dataURL } = file;
      let size = this.measured.get(file);
      if (size?.data !== dataURL) {
        const [width, height] = await this.inspect(mimeType, dataURL);
        size = { data: dataURL, pixels: width * height };
        this.measured.set(file, size);
      }
      pixels += size.pixels;
      if (pixels > imagePolicy.maxScenePixels) throw new Error("These images exceed the drawing's pixel limit.");
    }
  }
}

export function boundImageHistory<T extends { scene?: { files: BinaryFiles } }>(live: BinaryFiles, history: T[]) {
  const kept = new Set(Object.values(live));
  const budget = imagePolicy.maxSceneDataUrlBytes * 2;
  let bytes = [...kept].reduce((total, file) => total + file.dataURL.length, 0);
  for (let index = history.length - 1; index >= 0; index--) {
    for (const file of Object.values(history[index].scene?.files ?? {})) {
      if (kept.has(file)) continue;
      kept.add(file);
      bytes += file.dataURL.length;
    }
    if (bytes > budget) {
      history.splice(0, index + 1);
      break;
    }
  }
}
