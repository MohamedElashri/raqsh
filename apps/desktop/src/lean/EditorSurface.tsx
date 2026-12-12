import "./excalidraw-assets";
import { invoke } from "@tauri-apps/api/core";
import { CaptureUpdateAction, convertToExcalidrawElements, Excalidraw, FONT_FAMILY, getDataURL, isElementLink } from "@excalidraw/excalidraw";
import "@excalidraw/excalidraw/index.css";
import { useLayoutEffect, useState, useRef, type MutableRefObject } from "react";
import type { ExcalidrawElement, OrderedExcalidrawElement } from "@excalidraw/excalidraw/element/types";
import type { AppState, BinaryFileData, BinaryFiles, ExcalidrawImperativeAPI, LibraryItems, UIOptions } from "@excalidraw/excalidraw/types";
import { id, type Card, type Change, type ExcalidrawScene, type Id } from "../model";
import type { Board, View } from "./board";
import { emptySelection, geometry, removeObjects, topmost } from "./editing";
import { cardElements, cardId, composeScene, edgeId, isTypedId, penWidthScale, sceneAppState, snapshotScene } from "./scene";
import { ImageBudget, imagePolicy } from "./image-budget";

const libraryKey = "raqsh.excalidraw.library";

function openDrawingLibrary(): LibraryItems {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(libraryKey) ?? "[]");
    return Array.isArray(stored) ? stored : [];
  } catch {
    return [];
  }
}

const options: UIOptions = {
  canvasActions: { export: false, saveAsImage: false, loadScene: false, saveToActiveFile: false,
    clearCanvas: false, toggleTheme: false },
  tools: { image: false },
};

const toolTypes = {
  select: "selection", pan: "hand", pen: "freedraw", text: "text", arrow: "arrow", connect: "selection",
  eraser: "eraser", rectangle: "rectangle", diamond: "diamond", ellipse: "ellipse", line: "line",
  image: "image", frame: "frame", laser: "laser",
} as const;
export type Tool = keyof typeof toolTypes;
export type BoardSelection = { cards: Set<Id>; edges: Set<Id>; elements: Set<string> };
export const blankSelection = (): BoardSelection => ({ cards: new Set(), edges: new Set(), elements: new Set() });
export const countSelection = (selection: BoardSelection) => selection.cards.size + selection.edges.size + selection.elements.size;

type Props = {
  board: Board;
  scene: ExcalidrawScene;
  container: MutableRefObject<HTMLDivElement | null>;
  cardsLayer: MutableRefObject<HTMLDivElement | null>;
  cards: MutableRefObject<Map<Id, HTMLDivElement>>;
  active: MutableRefObject<boolean>;
  controller: MutableRefObject<ExcalidrawImperativeAPI | null>;
  sync: MutableRefObject<(() => void) | undefined>;
  chooseImage: MutableRefObject<(() => void) | undefined>;
  selection: BoardSelection;
  view: MutableRefObject<View>;
  tool: Tool;
  keepTool: boolean;
  dark: boolean;
  readOnly: boolean;
  viewOnly: boolean;
  canEdit: () => boolean;
  onReady: () => void;
  onView: (zoom: number) => void;
  onTool: (tool: Tool) => void;
  onSelection: (selection: BoardSelection) => void;
  onEditCard: (card: Card) => void;
  onConnect: (card: Card) => void;
  onSettle: () => void;
  onNotice: (message: string) => void;
  onCommit: (changes: Change[], scene: ExcalidrawScene | undefined, selection: BoardSelection) => boolean;
};

const sameSelection = (left: BoardSelection, right: BoardSelection) => (["cards", "edges", "elements"] as const)
  .every((kind) => left[kind].size === right[kind].size && [...left[kind]].every((id) => right[kind].has(id)));

export default function EditorSurface(props: Props) {
  const current = useRef(props);
  current.current = props;
  const { board, active, controller } = props;
  const drawingFrame = useRef(0);
  const pointer = useRef(false);
  const initialized = useRef(false);
  const typedGeometry = useRef<string>();
  const typed = useRef<readonly ExcalidrawElement[]>([]);
  const model = useRef<ExcalidrawScene>();
  const settled = useRef(props.scene);
  const typedVersions = useRef(new Map<string, number>());
  const nativeTool = useRef("");
  const synchronizedTool = useRef<Tool>();
  const lastZoom = useRef(100);
  const imageInput = useRef<HTMLInputElement>(null);
  const insertingImage = useRef(false);
  const [images] = useState(() => new ImageBudget((mime, data) => invoke<[number, number]>("inspect_scene_image", { mime, data })));
  const [registry, setRegistry] = useState<{ version: number; focus: boolean; state?: Partial<AppState> }>({ version: 0, focus: true });

  function geometryKey() {
    return board.nodes.map(({ id, x, y, width, height }) => [id, x, y, width, height].join(":"))
      .concat(board.edges.map(({ id, from, to, kind }) => [id, from, to, kind].join(":"))).join("|");
  }

  function initial() {
    const { scene } = current.current;
    typedGeometry.current = geometryKey();
    typed.current = cardElements(board.nodes, board.edges);
    return {
      elements: structuredClone(composeScene(typed.current, scene)),
      files: structuredClone(scene.files),
      libraryItems: openDrawingLibrary(),
      appState: { ...sceneAppState(scene), currentItemFontFamily: FONT_FAMILY.Excalifont,
        currentItemFontSize: 17, currentItemRoughness: 0, currentItemStrokeColor: "#1b1b19",
        currentItemStrokeWidth: 2, currentItemRoundness: "sharp" as const, ...registry.state },
    };
  }

  function compactImages(api: ExcalidrawImperativeAPI, files: BinaryFiles, state: AppState) {
    if (Object.keys(api.getFiles()).every((id) => Object.hasOwn(files, id))) return false;
    // The pinned SDK only adds files through its public API. A fresh canvas
    // releases its file registry and decoded cache. Raqsh owns undo history.
    cancelAnimationFrame(drawingFrame.current);
    drawingFrame.current = 0;
    initialized.current = false;
    synchronizedTool.current = undefined;
    controller.current = null;
    const savedState = Object.fromEntries(Object.entries(state).filter(([key]) => key.startsWith("currentItem")));
    const { scrollX, scrollY, zoom, openSidebar, activeTool } = state;
    const focus = !!current.current.container.current?.contains(document.activeElement);
    setRegistry(({ version }) => ({ version: version + 1, focus, state: { ...savedState, scrollX, scrollY, zoom, openSidebar, activeTool } }));
    return true;
  }

  function acceptProjection(api: ExcalidrawImperativeAPI, state = api.getAppState()) {
    const elements = api.getSceneElements();
    typedVersions.current = new Map(elements.filter((element) => isTypedId(element.id))
      .map((element) => [element.id, element.versionNonce]));
    settled.current = snapshotScene(current.current.scene, elements, api.getFiles(), state);
  }

  function sync(force = false) {
    const api = controller.current;
    if (!api || !initialized.current || (!force && active.current)) return;
    const { tool, keepTool, selection, scene } = current.current;
    const state = api.getAppState();
    if (synchronizedTool.current !== tool || state.activeTool.locked !== keepTool) {
      const toolChanged = synchronizedTool.current !== tool;
      synchronizedTool.current = tool;
      nativeTool.current = toolTypes[tool];
      api.setActiveTool({ type: toolTypes[tool], locked: keepTool });
      if (toolChanged && tool === "pen") api.updateScene({
        appState: { currentItemStrokeWidth: 2 / penWidthScale }, captureUpdate: CaptureUpdateAction.NEVER,
      });
    }
    const signature = geometryKey();
    const changed = model.current !== scene || typedGeometry.current !== signature;
    if (!changed && !force && drawingFrame.current) return;
    if (typedGeometry.current !== signature) {
      typedGeometry.current = signature;
      typed.current = cardElements(board.nodes, board.edges);
    }
    const selected = Object.fromEntries([
      ...Array.from(selection.cards, cardId), ...Array.from(selection.edges, edgeId), ...selection.elements,
    ].map((key) => [key, true] as const));
    const same = Object.keys(selected).length === Object.keys(state.selectedElementIds).length
      && Object.keys(selected).every((key) => state.selectedElementIds[key]);
    model.current = scene;
    if (changed || force) {
      if (compactImages(api, scene.files, state)) return;
      const loaded = api.getFiles();
      const files = Object.values(scene.files).filter((file) => !Object.hasOwn(loaded, file.id)).map((file) => ({ ...file }));
      if (files.length) api.addFiles(files);
      api.updateScene({ elements: structuredClone(composeScene(typed.current, scene)),
        appState: { ...sceneAppState(scene), selectedElementIds: selected }, captureUpdate: CaptureUpdateAction.NEVER });
      acceptProjection(api, { ...state, ...sceneAppState(scene) });
    } else if (!same) {
      api.updateScene({ appState: { selectedElementIds: selected }, captureUpdate: CaptureUpdateAction.NEVER });
    }
  }

  function settle() {
    cancelAnimationFrame(drawingFrame.current);
    drawingFrame.current = 0;
    const api = controller.current;
    if (!api || !initialized.current) return;
    const state = api.getAppState();
    active.current = pointer.current || !!(state.newElement || state.multiElement || state.editingTextElement || state.pendingImageElementId);
    if (active.current) return;
    const { readOnly, canEdit, onCommit, onNotice, onSettle, onSelection, selection, scene } = current.current;
    if (readOnly || !canEdit()) return;
    if (model.current !== scene || typedGeometry.current !== geometryKey()) {
      sync(true);
      onSettle();
      return;
    }
    const elements = api.getSceneElements();
    const live = new Map(elements.map((element) => [element.id, element]));
    const selected = blankSelection();
    const removed = emptySelection();
    const moved = new Map<Id, Card>();
    let resetTyped = false;
    for (const card of board.nodes) {
      const key = cardId(card.id);
      const element = live.get(key);
      if (!element) { removed.cards.add(card.id); continue; }
      if (state.selectedElementIds[key]) selected.cards.add(card.id);
      if (element.versionNonce === typedVersions.current.get(key)) continue;
      const { x, y, width, height, angle } = element;
      // The Rust graph owns card geometry and styling. A proxy can only move or resize.
      if (angle || element.type !== "rectangle") { resetTyped = true; continue; }
      const next = { ...card, x: geometry(x), y: geometry(y), width: Math.max(48, Math.min(4096, geometry(width))),
        height: Math.max(32, Math.min(4096, geometry(height))) };
      if (next.x !== card.x || next.y !== card.y || next.width !== card.width || next.height !== card.height) {
        moved.set(card.id, next);
      } else {
        const template = typed.current.find((candidate) => candidate.id === key)!;
        resetTyped ||= element.opacity !== 0 || element.locked || !!element.groupIds.length
          || !!element.frameId || element.strokeColor !== template.strokeColor || element.backgroundColor !== template.backgroundColor;
        if (!resetTyped) typedVersions.current.set(key, element.versionNonce);
      }
    }
    for (const edge of board.edges) {
      const key = edgeId(edge.id);
      if (!live.has(key)) removed.edges.add(edge.id);
      else if (state.selectedElementIds[key]) selected.edges.add(edge.id);
    }
    const changes = removeObjects(board, removed);
    for (const node of moved.values()) changes.unshift({ type: "setNode", node });
    const next = snapshotScene(settled.current, elements, api.getFiles(), state);
    for (const element of next.elements) if (state.selectedElementIds[element.id]) selected.elements.add(element.id);
    if (changes.length || next !== settled.current) {
      if (!onCommit(changes, next === settled.current ? undefined : next, selected)) sync(true);
      else if (!changes.length && !resetTyped) {
        model.current = next;
        settled.current = next;
        compactImages(api, next.files, state);
      }
    } else {
      if (!sameSelection(selected, selection)) onSelection(selected);
      if (resetTyped) {
        onNotice("Task cards use the board's card style.");
        sync(true);
      } else compactImages(api, scene.files, state);
    }
    if (api === controller.current) api.history.clear();
    onSettle();
  }

  function queueSettle() {
    if (!drawingFrame.current) drawingFrame.current = requestAnimationFrame(settle);
  }

  function change(elements: readonly OrderedExcalidrawElement[], state: AppState) {
    if (state.isLoading) return;
    const { cards, cardsLayer, container, view, onView, onTool } = current.current;
    const zoom = state.zoom.value;
    view.current = { x: state.scrollX * zoom, y: state.scrollY * zoom, zoom };
    if (cardsLayer.current) cardsLayer.current.style.transform = `translate(${view.current.x}px, ${view.current.y}px) scale(${zoom})`;
    const rounded = Math.round(zoom * 100);
    if (rounded !== lastZoom.current) {
      lastZoom.current = rounded;
      onView(rounded);
    }
    for (const element of elements) {
      const card = element.customData?.raqshCard;
      const item = typeof card === "string" && element.id === cardId(card) ? cards.current.get(card) : undefined;
      if (!item || element.isDeleted) continue;
      item.style.left = `${element.x}px`;
      item.style.top = `${element.y}px`;
      item.style.width = `${element.width}px`;
      item.style.height = `${element.height}px`;
    }
    active.current = pointer.current || !!(state.newElement || state.multiElement || state.editingTextElement || state.pendingImageElementId);
    if (!initialized.current && controller.current) {
      initialized.current = true;
      model.current = current.current.scene;
      acceptProjection(controller.current);
      if (registry.version && state.activeTool.type === toolTypes[current.current.tool]) {
        nativeTool.current = state.activeTool.type;
        synchronizedTool.current = current.current.tool;
      }
      if (registry.version === 0) current.current.onReady();
      if (registry.focus) container.current?.querySelector<HTMLElement>(".excalidraw")?.focus({ preventScroll: true });
      sync();
    } else if (state.activeTool.type !== nativeTool.current) {
      const tool = (Object.keys(toolTypes) as Tool[]).find((key) => toolTypes[key] === state.activeTool.type);
      if (tool) {
        nativeTool.current = state.activeTool.type;
        synchronizedTool.current = tool;
        onTool(tool);
      }
    }
    if (!active.current) queueSettle();
  }

  useLayoutEffect(() => {
    props.sync.current = settle;
    props.chooseImage.current = () => imageInput.current?.click();
    sync();
  });
  useLayoutEffect(() => () => cancelAnimationFrame(drawingFrame.current), []);

  function hit(clientX: number, clientY: number): Card | undefined {
    const rect = current.current.container.current?.getBoundingClientRect();
    if (!rect) return;
    const { x, y, zoom } = current.current.view.current;
    const px = (clientX - rect.left - x) / zoom;
    const py = (clientY - rect.top - y) / zoom;
    return topmost(board.nodes, (card) => px >= card.x && py >= card.y && px <= card.x + card.width && py <= card.y + card.height);
  }

  async function dropImage(file: File, x: number, y: number) {
    const api = controller.current;
    if (!api || active.current || insertingImage.current || !props.canEdit() || props.readOnly) return;
    if (!imagePolicy.mimeTypes.includes(file.type) || file.size > imagePolicy.maxFileBytes) {
      props.onNotice("Choose a PNG, JPEG, GIF, WebP, AVIF or SVG image up to 4 MiB.");
      return;
    }
    insertingImage.current = true;
    try {
      const dataURL = await getDataURL(file);
      const fileId = id() as BinaryFileData["id"];
      const incoming = { id: fileId, dataURL, mimeType: file.type as BinaryFileData["mimeType"], created: Date.now() };
      const loaded = api.getFiles();
      await images.check(loaded, { [fileId]: incoming });
      if (!canInsert(api, loaded)) return;
      const image = new Image();
      image.src = dataURL;
      await image.decode();
      if (!canInsert(api, loaded)) return;
      if (Math.max(image.naturalWidth, image.naturalHeight) > imagePolicy.maxDimension ||
        image.naturalWidth * image.naturalHeight > imagePolicy.maxPixels) {
        throw new Error("Image dimensions exceed the drawing limit.");
      }
      const scale = Math.min(1, 600 / Math.max(image.naturalWidth, image.naturalHeight));
      const elements = api.getSceneElements();
      const frame = topmost(elements, (element) => element.type === "frame" && x >= element.x && y >= element.y
        && x <= element.x + element.width && y <= element.y + element.height);
      const [element] = convertToExcalidrawElements([{
        type: "image", x, y, width: image.naturalWidth * scale, height: image.naturalHeight * scale,
        status: "saved", fileId,
      }]);
      api.addFiles([incoming]);
      api.updateScene({ elements: [...elements, { ...element, frameId: frame?.id ?? null }],
        appState: { selectedElementIds: { [element.id]: true } }, captureUpdate: CaptureUpdateAction.NEVER });
    } catch (error) {
      props.onNotice(`Could not insert image. ${String(error)}`);
    } finally {
      insertingImage.current = false;
    }
  }

  function canInsert(api: ExcalidrawImperativeAPI, loaded: BinaryFiles) {
    return api === controller.current && api.getFiles() === loaded && !active.current && current.current.canEdit() && !current.current.readOnly;
  }

  function dropAtCenter(file?: File) {
    const rect = current.current.container.current?.getBoundingClientRect();
    const view = current.current.view.current;
    if (file && rect) void dropImage(file, (rect.width / 2 - view.x) / view.zoom, (rect.height / 2 - view.y) / view.zoom);
  }

  return <div className={`lean-canvas excalidraw-surface tool-${props.tool}`} ref={props.container}
    data-board-surface data-typed-selection={!!(props.selection.cards.size || props.selection.edges.size)} role="region" aria-label="Drawing canvas" aria-describedby="board-keyboard-summary"
    onDragOver={(event) => event.preventDefault()}
    onPasteCapture={(event) => {
      const file = event.clipboardData.files[0];
      if (!file) return;
      event.preventDefault();
      event.stopPropagation();
      dropAtCenter(file);
    }}
    onDropCapture={(event) => {
      // The SDK treats PNGs with scene metadata as imports that replace the
      // whole canvas. Insert local images without replacing task proxies.
      event.preventDefault();
      event.stopPropagation();
      const file = event.dataTransfer.files[0];
      if (!file) return;
      const { left, top } = event.currentTarget.getBoundingClientRect();
      const view = props.view.current;
      void dropImage(file, (event.clientX - left - view.x) / view.zoom, (event.clientY - top - view.y) / view.zoom);
    }}
    onContextMenuCapture={(event) => {
      if (!hit(event.clientX, event.clientY) && !props.selection.cards.size && !props.selection.edges.size) return;
      event.preventDefault();
      event.stopPropagation();
    }}
    onPointerDownCapture={(event) => {
      if (event.button !== 0) return;
      if (!props.viewOnly && !props.canEdit()) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      if (props.tool !== "connect" || props.readOnly) return;
      event.preventDefault();
      event.stopPropagation();
      const card = hit(event.clientX, event.clientY);
      if (card) props.onConnect(card);
    }}
    onDoubleClickCapture={(event) => {
      const card = props.tool === "select" ? hit(event.clientX, event.clientY) : undefined;
      if (!card) return;
      event.preventDefault();
      event.stopPropagation();
      props.onEditCard(card);
    }}>
    <input ref={imageInput} type="file" accept={imagePolicy.mimeTypes.join(",")} hidden onChange={(event) => {
      const file = event.currentTarget.files?.[0];
      event.currentTarget.value = "";
      dropAtCenter(file);
    }} />
    <Excalidraw key={registry.version} excalidrawAPI={(api) => { controller.current = api; }} initialData={initial} onChange={change}
      UIOptions={options} theme={props.dark ? "dark" : "light"} viewModeEnabled={props.readOnly}
      onPaste={async ({ files, elements }) => {
        if (elements?.some((element) => element.type === "embeddable" || element.type === "iframe")) {
          current.current.onNotice("The drawing contains an unsupported embedded item.");
          return false;
        }
        if (!files) return true;
        const api = controller.current;
        if (!api || insertingImage.current) return false;
        const loaded = api.getFiles();
        if (!canInsert(api, loaded)) return false;
        insertingImage.current = true;
        try {
          await images.check(loaded, files);
          return canInsert(api, loaded);
        } catch (error) {
          current.current.onNotice(`Could not paste drawing images. ${String(error)}`);
          return false;
        } finally {
          insertingImage.current = false;
        }
      }}
      aiEnabled={false} validateEmbeddable={false} onLinkOpen={(element, event) => {
        event.preventDefault();
        const api = controller.current;
        if (!api || !element.link || !isElementLink(element.link)) return;
        const id = new URL(element.link).searchParams.get("element");
        const targets = api.getSceneElements().filter((item) => item.id === id || (id && item.groupIds.includes(id)));
        if (targets.length) api.scrollToContent(targets, { animate: true });
      }}
      onLibraryChange={(items) => {
        if (current.current.viewOnly) return;
        try {
          localStorage.setItem(libraryKey, JSON.stringify(items));
        } catch {
          current.current.onNotice("The drawing library could not be saved in this profile.");
        }
      }}
      onDuplicate={(next, existing) => {
        const ids = new Set(existing.map((item) => item.id));
        return next.filter((item) => ids.has(item.id) || (!item.customData?.raqshCard && !item.customData?.raqshEdge));
      }}
      autoFocus={registry.focus} onPointerDown={() => { pointer.current = active.current = true; }}
      onPointerUp={() => { pointer.current = false; queueSettle(); }} />
  </div>;
}
