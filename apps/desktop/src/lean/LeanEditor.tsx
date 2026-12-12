import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent, type MutableRefObject } from "react";
import type { ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";
import { id, kinds, makeCard, priorities, statuses, type Card, type Change, type ExcalidrawScene, type Id,
  type Drawing, type OpenBoard, type Operation, type Point, type Receipt } from "../model";
import type { Board, View } from "./board";
import { Checkpoint, type SaveState } from "./checkpoint";
import { boundImageHistory } from "./image-budget";
import { boundedOffset, duplicateSelection, geometry, movableBounds, removeObjects } from "./editing";
import { mergeCardDraft, retainHistory, type CardDraft } from "./revision";
import EditorSurface, { blankSelection, countSelection, type BoardSelection, type Tool } from "./EditorSurface";
import { cardId, exportScene, openScene } from "./scene";
import AgentPanel from "./AgentPanel";
import { AgentBriefDialog } from "./AgentBriefDialog";
import { createAgentBrief, type AgentBrief } from "./agent-brief";
import VerificationDialog from "./VerificationDialog";
import { brand } from "../generated/brand";
import { Icon } from "../Icon";
import { Modal } from "../Modal";
import { SaveBoardTemplate } from "../BoardTemplates";
import "../editor.css";
import "./lean.css";

type Edit = { card: Card; fresh: boolean; baseline?: Card; review?: string };
type Delta = Pick<Receipt, "revision" | "changes">;
type DeltaPage = { revision: number; deltas: Delta[]; nextRevision: number; snapshot?: Pick<Board, "nodes" | "edges"> };
type HistoryAction = "record" | "undo" | "redo";
type HistoryEntry = { changes: Change[]; scene?: ExcalidrawScene; undoProof?: number[] };
type Submission = {
  operation: Operation; scene?: ExcalidrawScene; history: HistoryAction; selection?: BoardSelection;
  draft?: CardDraft; baselines: (number | undefined)[];
  undoProof?: number[]; preparedDrawing?: { expected: number; drawing: Drawing }; uncertain?: boolean;
};
type FailedSubmission = { submission: Submission; code: string; currentRevision?: number };
export type CloseIntent = "board" | "window" | "restart";
type Props = {
  opened: OpenBoard;
  fitOnOpen: boolean;
  registerClose: MutableRefObject<((intent: CloseIntent) => void) | undefined>;
  onClose: (error?: string) => void;
  onReopen: (board: OpenBoard) => void;
  dark: boolean;
  readOnly: boolean;
  onSettings: (trigger: HTMLElement) => void;
  onLicence: (trigger: HTMLElement) => void;
};

const tools: { id: Exclude<Tool, "connect" | "frame" | "laser">; label: string; key?: string; number?: string }[] = [
  { id: "pan", label: "Hand", key: "h" },
  { id: "select", label: "Selection", key: "v", number: "1" },
  { id: "rectangle", label: "Rectangle", key: "r", number: "2" },
  { id: "diamond", label: "Diamond", key: "d", number: "3" },
  { id: "ellipse", label: "Ellipse", key: "o", number: "4" },
  { id: "arrow", label: "Arrow", key: "a", number: "5" },
  { id: "line", label: "Line", key: "l", number: "6" },
  { id: "pen", label: "Draw", key: "p", number: "7" },
  { id: "text", label: "Text", key: "t", number: "8" },
  { id: "image", label: "Insert image", number: "9" },
  { id: "eraser", label: "Eraser", key: "e", number: "0" },
];
const ordered = (a: Card, b: Card) => a.order - b.order || a.id.localeCompare(b.id);
const setNode = (node: Card): Change => ({ type: "setNode", node });
const choices = (values: Record<string, string>) => Object.entries(values).map(([value, label]) => (
  <option key={value} value={value}>{label}</option>
));

function deadline<T>(task: Promise<T>, timeout: number) {
  return new Promise<T>((resolve, reject) => {
    const timer = window.setTimeout(() => reject(new Error("Board storage is still responding. Try again.")), timeout);
    void task.then(resolve, reject).finally(() => window.clearTimeout(timer));
  });
}

export default function LeanEditor({ opened, fitOnOpen, registerClose, onClose, onReopen, dark, readOnly, onSettings, onLicence }: Props) {
  const { scope, board: info, drawing } = opened;
  const [board] = useState<Board>(() => ({ ...drawing, nodes: opened.nodes.sort(ordered), edges: opened.edges }));
  const [nodeIndex] = useState(() => new Map(board.nodes.map((node) => [node.id, node])));
  const [scene, setScene] = useState(() => openScene(drawing));
  const sceneRef = useRef(scene);
  const [tool, setTool] = useState<Tool>("select");
  const [keepTool, setKeepTool] = useState(false);
  const [zoomPercent, setZoomPercent] = useState(100);
  const [selection, setSelection] = useState(blankSelection);
  const [edit, setEdit] = useState<Edit>();
  const [inspector, setInspector] = useState(false);
  const [review, setReview] = useState<Card | "summary">();
  const [agents, setAgents] = useState(false);
  const [keyboardHelp, setKeyboardHelp] = useState(false);
  const [agentBrief, setAgentBrief] = useState<AgentBrief>();
  const [savingTemplate, setSavingTemplate] = useState(false);
  const [saveState, setSaveState] = useState<SaveState>({
    message: `Drawing checkpoint ${info.drawingRevision}`,
    failed: false,
  });
  const [notice, setNotice] = useState(opened.drawingRepaired
    ? "Unsupported drawing content was omitted. The pre-upgrade library backup keeps the original scene." : "");
  const [pending, setPending] = useState(false);
  const [closeFailure, setCloseFailure] = useState<{ intent: CloseIntent; message: string; ownershipUnknown?: boolean }>();
  const [syncFailure, setSyncFailure] = useState(false);
  const [, refresh] = useState(0);
  const update = () => refresh((value) => value + 1);

  const panel = useRef<HTMLDivElement>(null);
  const menu = useRef<HTMLDetailsElement>(null);
  const moreTools = useRef<HTMLDetailsElement>(null);
  const canvas = useRef<HTMLDivElement>(null);
  const controller = useRef<ExcalidrawImperativeAPI>(null);
  const settleScene = useRef<() => void>();
  const chooseImage = useRef<() => void>();
  const active = useRef(false);
  const cardsLayer = useRef<HTMLDivElement>(null);
  const cards = useRef(new Map<Id, HTMLDivElement>());
  const list = useRef<HTMLOListElement>(null);
  const listToggle = useRef<HTMLButtonElement>(null);
  const agentsToggle = useRef<HTMLButtonElement>(null);
  const selectionRef = useRef(selection);
  const focusedCard = useRef<Id>();
  const view = useRef<View>({ x: 0, y: 0, zoom: 1 });
  const revision = useRef(info.semanticRevision);
  const undoHistory = useRef<HistoryEntry[]>([]);
  const redoHistory = useRef<HistoryEntry[]>([]);
  const semantic = useRef<Promise<void>>();
  const failed = useRef<FailedSubmission>();
  const dependency = useRef<Id>();
  const latestClose = useRef<(intent: CloseIntent) => void>();
  const locked = useRef(false);
  const draftChanged = useRef(false);
  const editAnchor = useRef<HTMLElement>();
  const briefAnchor = useRef<HTMLElement>();
  const remoteTimer = useRef(0);
  const remoteNeeded = useRef(false);
  const remoteBusy = useRef(false);
  const mounted = useRef(false);
  const remoteRefresh = useRef<() => void>();
  const [saver] = useState(() => new Checkpoint(scope, info.drawingRevision, drawing, setSaveState, undefined, opened.drawingGeneration));
  useEffect(() => {
    saver.setPaused(readOnly);
    if (readOnly) {
      dependency.current = undefined;
      setTool("select");
    }
  }, [readOnly, saver]);
  useEffect(() => {
    const flushHidden = () => {
      if (document.hidden && !locked.current) void saver.flush().catch(() => {});
    };
    document.addEventListener("visibilitychange", flushHidden);
    registerClose.current = (intent) => latestClose.current?.(intent);
    return () => {
      registerClose.current = undefined;
      saver.dispose();
      document.removeEventListener("visibilitychange", flushHidden);
    };
  }, [registerClose, saver]);

  useEffect(() => {
    mounted.current = true;
    const subscription = listen<[OpenBoard["scope"], number]>("board-remote-revision", ({ payload }) => {
      const [owner, next] = payload;
      if (owner.instance === scope.instance && next > revision.current) scheduleRemote();
    });
    void subscription.then(() => {
      if (mounted.current) scheduleRemote();
    }).catch((error) => setNotice(String(error)));
    return () => {
      mounted.current = false;
      clearTimeout(remoteTimer.current);
      void subscription.then((stop) => stop()).catch(() => {});
    };
  }, [scope]);

  function scheduleRemote() {
    remoteNeeded.current = true;
    if (!mounted.current || remoteTimer.current || remoteBusy.current || active.current || semantic.current
      || unknownWrite() || locked.current) return;
    remoteTimer.current = window.setTimeout(() => {
      remoteTimer.current = 0;
      remoteRefresh.current?.();
    }, 30);
  }

  remoteRefresh.current = () => {
    if (!mounted.current || !remoteNeeded.current || remoteBusy.current || active.current || semantic.current
      || unknownWrite() || locked.current || edit) return;
    remoteNeeded.current = false;
    remoteBusy.current = true;
    void invoke<DeltaPage>("board_deltas", { scope, since: revision.current })
      .then((page) => {
        if (!mounted.current) return;
        setSyncFailure(false);
        const changes = page.deltas.filter((delta) => delta.revision > revision.current);
        if (page.snapshot || changes.length) {
          if (page.snapshot) replaceSnapshot(page.revision, page.snapshot);
          else project(changes);
          const remoteChanges = page.snapshot ? undefined : changes.flatMap((delta) => delta.changes);
          const undo = retainHistory(undoHistory.current, remoteChanges);
          const redo = retainHistory(redoHistory.current, remoteChanges);
          const expired = undo !== undoHistory.current || redo !== redoHistory.current;
          undoHistory.current = undo;
          redoHistory.current = redo;
          if (!failed.current) setNotice(expired
            ? "Undo history was shortened because a paired client changed related objects."
            : `Paired client update · revision ${revision.current}`);
        }
        if (page.nextRevision < page.revision) remoteNeeded.current = true;
      }).catch((error) => {
        if (mounted.current) {
          setSyncFailure(true);
          setNotice(String(error));
        }
      }).finally(() => {
        remoteBusy.current = false;
        if (mounted.current) update();
        if (remoteNeeded.current) scheduleRemote();
      });
  };

  useEffect(() => {
    if (!edit && remoteNeeded.current) scheduleRemote();
  }, [edit]);

  function replaceSnapshot(nextRevision: number, snapshot: Pick<Board, "nodes" | "edges">) {
    board.nodes = snapshot.nodes.sort(ordered);
    board.edges = snapshot.edges;
    nodeIndex.clear();
    for (const card of board.nodes) nodeIndex.set(card.id, card);
    const picked = selectionRef.current;
    const edgeIds = new Set(board.edges.map(({ id }) => id));
    chooseSelection({ ...picked, cards: new Set([...picked.cards].filter((id) => nodeIndex.has(id))),
      edges: new Set([...picked.edges].filter((id) => edgeIds.has(id))) });
    revision.current = nextRevision;
    update();
  }

  function project(deltas: Delta[]) {
    const picked = selectionRef.current;
    let pruned: BoardSelection | undefined;
    for (const delta of deltas) {
      for (const change of delta.changes) {
        switch (change.type) {
          case "setNode": {
            const index = board.nodes.findIndex((node) => node.id === change.node.id);
            const node = change.node;
            if (index < 0) board.nodes.push(node);
            else board.nodes[index] = node;
            nodeIndex.set(node.id, node);
            break;
          }
          case "removeNode": {
            const index = board.nodes.findIndex((node) => node.id === change.id);
            if (index >= 0) board.nodes.splice(index, 1);
            nodeIndex.delete(change.id);
            if (picked.cards.has(change.id)) {
              pruned ??= { ...picked, cards: new Set(picked.cards), edges: new Set(picked.edges) };
              pruned.cards.delete(change.id);
            }
            break;
          }
          case "setEdge": {
            const index = board.edges.findIndex((edge) => edge.id === change.edge.id);
            if (index < 0) board.edges.push(change.edge);
            else board.edges[index] = change.edge;
            break;
          }
          case "removeEdge": {
            const index = board.edges.findIndex((edge) => edge.id === change.id);
            if (index >= 0) board.edges.splice(index, 1);
            if (picked.edges.has(change.id)) {
              pruned ??= { ...picked, cards: new Set(picked.cards), edges: new Set(picked.edges) };
              pruned.edges.delete(change.id);
            }
            break;
          }
        }
      }
      revision.current = delta.revision;
    }
    if (pruned) chooseSelection(pruned);
    board.nodes.sort(ordered);
    update();
  }

  function chooseSelection(next: BoardSelection) {
    selectionRef.current = next;
    if (next.cards.size === 1) focusedCard.current = next.cards.values().next().value;
    setSelection(next);
  }

  function send(submission: Submission) {
    failed.current = undefined;
    setNotice("Saving board changes…");
    let requested = false;
    semantic.current = (async () => {
      if (submission.scene && !submission.preparedDrawing) {
        await saver.flush();
        submission.preparedDrawing = { expected: saver.savedRevision,
          drawing: { strokes: [], labels: [], arrows: [], excalidraw: submission.scene } };
      }
      requested = true;
      return invoke<Receipt>("apply_operation", { scope, operation: submission.operation,
        edit: { drawing: submission.preparedDrawing, undoProof: submission.undoProof } });
    })()
      .then((receipt) => {
        project([receipt]);
        finishEdit(submission.scene, receipt.inverse, submission.history, submission.selection,
          receipt.undoProof, receipt.drawingRevision);
        setNotice(`Saved · revision ${receipt.revision}`);
      })
      .catch((error: unknown) => {
        const reply = typeof error === "object" && error !== null ? error as {
          code?: string; message?: string; currentRevision?: number;
        } : undefined;
        const code = reply?.code ?? "transport";
        if (requested && (code === "transport" || code === "storage")) submission.uncertain = true;
        failed.current = { submission, code, currentRevision: reply?.currentRevision };
        if (code === "revision_conflict") {
          setNotice("The board changed while you were editing. Your change is available for review.");
          scheduleRemote();
        } else {
          setNotice(reply?.message ?? String(error));
        }
      })
      .finally(() => {
        semantic.current = undefined;
        update();
        if (remoteNeeded.current) scheduleRemote();
      });
  }

  function unknownWrite() {
    return !!failed.current?.submission.uncertain;
  }

  async function dismissEdit() {
    const failure = failed.current;
    if (!failure || remoteBusy.current || semantic.current || locked.current) return;
    if (unknownWrite()) {
      remoteBusy.current = true;
      update();
      try {
        const snapshot = await invoke<OpenBoard>("board_snapshot", { scope });
        replaceSnapshot(snapshot.board.semanticRevision, snapshot);
        if (failure.submission.preparedDrawing) {
          replaceDrawing(openScene(snapshot.drawing));
          saver.adopt(snapshot.board.drawingRevision);
        }
        undoHistory.current = [];
        redoHistory.current = [];
        setSyncFailure(false);
      } catch (error) {
        setNotice(String(error));
        return;
      } finally {
        remoteBusy.current = false;
        update();
      }
    }
    failed.current = undefined;
    setNotice("");
    if (remoteNeeded.current) scheduleRemote();
  }

  function canEdit() {
    return !readOnly && !locked.current && !semantic.current && !failed.current && !remoteBusy.current;
  }

  function targetRevision(change: Change) {
    switch (change.type) {
      case "setNode": return nodeIndex.get(change.node.id)?.revision;
      case "removeNode": return nodeIndex.get(change.id)?.revision;
      case "setEdge": return board.edges.find((edge) => edge.id === change.edge.id)?.revision;
      case "removeEdge": return board.edges.find((edge) => edge.id === change.id)?.revision;
    }
  }

  function recoverEdit() {
    const failure = failed.current;
    if (!failure || remoteBusy.current || locked.current) return;
    const { submission } = failure;
    if (unknownWrite()) {
      if (failure.code === "transport" || failure.code === "storage") send(submission);
      else void dismissEdit();
      return;
    }
    if (failure.code === "transport" || failure.code === "storage") {
      send(submission);
      return;
    }
    if (failure.code === "revision_conflict" && (remoteNeeded.current || syncFailure
      || revision.current < (failure.currentRevision ?? 0))) {
      scheduleRemote();
      return;
    }
    if (submission.draft) {
      const { card: pending, original, fresh } = submission.draft;
      const current = nodeIndex.get(pending.id);
      const card = current ? mergeCardDraft(original, pending, current) : { ...pending, id: fresh ? pending.id : id() };
      if (card.parent && nodeIndex.get(card.parent)?.kind !== "group") card.parent = null;
      const review = !fresh && !current ? "The original card was removed. You can create a new card from your draft."
        : "Review your draft against the latest board before saving.";
      failed.current = undefined;
      draftChanged.current = true;
      openEdit({ card, baseline: current, fresh: !current, review });
      return;
    }
    if (failure.code !== "revision_conflict") return;
    const { changes } = submission.operation;
    if (changes.some((change, index) => change.type === "removeNode" || targetRevision(change) !== submission.baselines[index])) {
      setNotice("Some objects in this change were edited. Dismiss the pending change to edit the current objects.");
      return;
    }
    send({ ...submission, history: "record", preparedDrawing: undefined,
      operation: { id: id(), expectedRevision: revision.current, changes } });
  }

  function commit(changes: Change[], nextScene?: ExcalidrawScene, history: HistoryAction = "record", selected?: BoardSelection,
    draft?: CardDraft, undoProof?: number[]) {
    if (!canEdit() || (!changes.length && !nextScene)) return false;
    if (!undoProof && changes.length > 64) {
      setNotice("This edit affects more than 64 cards or links. Select fewer objects and try again.");
      return false;
    }
    if (changes.length) {
      send({ operation: { id: id(), expectedRevision: revision.current, changes }, scene: nextScene, history,
        selection: selected, draft, undoProof, baselines: changes.map(targetRevision) });
    } else {
      finishEdit(nextScene, [], history, selected);
    }
    return true;
  }

  function replaceDrawing(nextScene: ExcalidrawScene) {
    sceneRef.current = nextScene;
    setScene(nextScene);
    drawing.excalidraw = nextScene;
    drawing.strokes = [];
    drawing.labels = [];
    drawing.arrows = [];
  }

  function finishEdit(nextScene: ExcalidrawScene | undefined, inverse: Change[], history: HistoryAction, selected?: BoardSelection,
    undoProof?: number[], drawingRevision?: number) {
    const entry: HistoryEntry = { changes: inverse, scene: nextScene ? sceneRef.current : undefined, undoProof };
    if (nextScene) {
      replaceDrawing(nextScene);
      if (drawingRevision === undefined) saver.changed();
      else saver.adopt(drawingRevision);
    }
    if (selected) chooseSelection(selected);
    else if (nextScene) {
      const live = new Set(nextScene.elements.map(({ id }) => id));
      const picked = selectionRef.current;
      chooseSelection({ ...picked, elements: new Set([...picked.elements].filter((id) => live.has(id))) });
    }
    if (history === "undo") {
      undoHistory.current.pop();
      redoHistory.current.push(entry);
    } else {
      if (history === "redo") redoHistory.current.pop();
      else redoHistory.current = [];
      undoHistory.current.push(entry);
      if (undoHistory.current.length > 24) undoHistory.current.shift();
      if (history === "record" && nextScene) boundImageHistory(nextScene.files, undoHistory.current);
    }
    update();
  }

  function changeHistory(redo = false) {
    if (active.current || edit) return;
    const entry = (redo ? redoHistory : undoHistory).current.at(-1);
    if (entry) commit(entry.changes, entry.scene, redo ? "redo" : "undo", undefined, undefined, entry.undoProof);
  }

  function connect(card?: Card) {
    if (!card || readOnly || locked.current) return;
    const source = dependency.current;
    if (source && source !== card.id) {
      const accepted = commit([{ type: "setEdge", edge: { id: id(), from: source, to: card.id, kind: "dependency", revision: 0 } }]);
      if (accepted) dependency.current = undefined;
    } else {
      dependency.current = card.id;
      setNotice("Select the card that depends on this one.");
    }
  }

  function addCard() {
    if (edit || readOnly || locked.current || active.current || semantic.current || failed.current) return;
    const camera = view.current;
    const shift = 32 * (board.nodes.length % 7);
    const at: Point = [geometry((70 + shift - camera.x) / camera.zoom), geometry((90 + shift - camera.y) / camera.zoom)];
    openEdit({ card: makeCard("", at, (board.nodes.at(-1)?.order ?? -1) + 1), fresh: true });
  }

  function openEdit(next: Edit) {
    const active = document.activeElement;
    editAnchor.current = active instanceof HTMLElement ? active : undefined;
    setEdit(next);
  }

  function enterEdit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!edit || locked.current) return;
    const values = new FormData(event.currentTarget);
    const text = String(values.get("title")).trim();
    if (!text) return;
    if (new TextEncoder().encode(text).length > 1024) return setNotice("Enter a title of 1–1024 bytes.");
    if (semantic.current || failed.current) return;
    const card: Card = {
      ...edit.card, title: text, description: String(values.get("description")),
      kind: values.get("kind") as Card["kind"], status: values.get("status") as Card["status"],
      priority: values.get("priority") as Card["priority"], width: Number(values.get("width")),
      height: Number(values.get("height")), x: Number(values.get("x")), y: Number(values.get("y")),
      parent: (values.get("parent") || null) as Card["parent"],
    };
    if (edit.fresh || card.parent !== (edit.baseline ?? edit.card).parent) card.order = (board.nodes.at(-1)?.order ?? -1) + 1;
    if (!commit([setNode(card)], undefined, "record", { ...blankSelection(), cards: new Set([card.id]) },
      { original: edit.baseline ?? edit.card, card, fresh: edit.fresh })) return;
    closeEdit(surface());
  }

  async function flush() {
    await semantic.current;
    if (failed.current) throw new Error("Resolve the unsaved card change before closing or exporting.");
    await saver.flush();
  }

  function leave(intent: CloseIntent, discard = false) {
    if (locked.current) return;
    if (!discard && controller.current?.getAppState().editingTextElement) {
      setCloseFailure({ intent, message: "Finish editing the board text before closing.",
        ownershipUnknown: closeFailure?.ownershipUnknown });
      return;
    }
    if (!discard) settleScene.current?.();
    locked.current = true;
    setPending(true);
    setCloseFailure(undefined);
    saver.stopTimer();
    void (async () => {
      let boardClosed = false;
      let ownershipUnknown = closeFailure?.ownershipUnknown ?? false;
      try {
        if (!discard) {
          if (draftChanged.current) throw new Error("Save or cancel the open edit before closing.");
          await deadline(flush(), 4_000);
        }
        saver.stopTimer();
        ownershipUnknown = true;
        await deadline(invoke("close_board", { scope }), 4_000);
        boardClosed = true;
        saver.dispose();
        if (intent === "window") await invoke("finish_close");
        if (intent === "restart") await invoke("restart_updated");
        if (intent === "board") onClose();
      } catch (error) {
        if (boardClosed) onClose(String(error));
        else setCloseFailure({ intent, message: String(error), ownershipUnknown });
      } finally {
        locked.current = false;
        setPending(false);
      }
    })();
  }
  latestClose.current = leave;

  async function keepEditing() {
    if (!closeFailure || locked.current) return;
    if (!closeFailure.ownershipUnknown) {
      setCloseFailure(undefined);
      return;
    }
    locked.current = true;
    setPending(true);
    try {
      const reopened = await invoke<OpenBoard>("open_board", { project: scope.projectId, board: scope.boardId });
      if (reopened.scope.instance !== scope.instance) onReopen(reopened);
      else {
        setCloseFailure(undefined);
        remoteNeeded.current = true;
      }
    } catch (error) {
      setCloseFailure({ ...closeFailure, message: String(error) });
    } finally {
      locked.current = false;
      setPending(false);
      if (remoteNeeded.current) scheduleRemote();
    }
  }

  async function prepareExport(format: "png" | "svg" | "board") {
    if (locked.current || (active.current && !readOnly)) return;
    if (!readOnly && draftChanged.current) { setNotice("Save or cancel the open edit before exporting."); return; }
    if (!readOnly && controller.current?.getAppState().editingTextElement) {
      setNotice("Finish editing the board text before exporting.");
      return;
    }
    settleScene.current?.();
    locked.current = true;
    setPending(true);
    try {
      if (readOnly) await semantic.current;
      else await deadline(flush(), 4_000);
      let written: boolean;
      if (format === "board") written = await invoke<boolean>("export_board", { scope });
      else {
        const snapshot = await invoke<OpenBoard>("board_snapshot", { scope });
        const image = await exportScene(snapshot.nodes, snapshot.edges, openScene(snapshot.drawing), format);
        written = await invoke<boolean>("export_preview", await image.arrayBuffer(), { headers: { "x-board-image": format } });
      }
      if (written) setNotice("Export saved.");
    } catch (error) {
      setNotice(String(error));
    } finally {
      locked.current = false;
      setPending(false);
      if (remoteNeeded.current) scheduleRemote();
    }
  }

  function closeTemplateCapture() {
    setSavingTemplate(false);
    requestAnimationFrame(() => menu.current?.querySelector("summary")?.focus());
  }

  function zoom(factor: number) {
    const api = controller.current;
    if (!api || active.current) return;
    const { zoom, scrollX, scrollY, width, height } = api.getAppState();
    const value = Math.min(3, Math.max(0.1, zoom.value * factor)) as typeof zoom.value;
    api.updateScene({ appState: { zoom: { value },
      scrollX: scrollX + width / 2 * (1 / value - 1 / zoom.value),
      scrollY: scrollY + height / 2 * (1 / value - 1 / zoom.value) } });
  }

  function resetView() {
    const api = controller.current;
    if (api && !active.current) {
      const { zoom } = api.getAppState();
      api.updateScene({ appState: { scrollX: 0, scrollY: 0, zoom: { value: 1 as typeof zoom.value } } });
    }
  }

  function pickedCards() {
    return board.nodes.filter((card) => selectionRef.current.cards.has(card.id));
  }

  function openAgentBrief(trigger: HTMLElement) {
    const brief = createAgentBrief(info.title, board.nodes, board.edges, selectionRef.current.cards);
    if (!brief) return;
    briefAnchor.current = trigger;
    setAgentBrief(brief);
  }

  function closeAgentBrief() {
    const trigger = briefAnchor.current;
    briefAnchor.current = undefined;
    setAgentBrief(undefined);
    requestAnimationFrame(() => {
      const target = trigger?.isConnected && !trigger.matches(":disabled") ? trigger : surface();
      target?.focus({ preventScroll: true });
    });
  }

  function reorder(card: Card, direction: number) {
    const siblings = board.nodes.filter((node) => node.parent === card.parent);
    const other = siblings[siblings.indexOf(card) + direction];
    if (other) commit([setNode({ ...card, order: other.order }), setNode({ ...other, order: card.order })]);
  }

  function editCard(card: Card) {
    if (readOnly) selectCard(card);
    else if (!edit && canEdit()) {
      selectCard(card);
      openEdit({ card, fresh: false });
    }
  }

  function deleteSelected() {
    if (active.current || edit) return;
    const picked = selectionRef.current;
    const changes = removeObjects(board, picked);
    // Native Delete owns freeform deletion, including frame membership and bindings.
    if (picked.elements.size) {
      surface()?.dispatchEvent(new KeyboardEvent("keydown", { key: "Delete", code: "Delete", bubbles: true }));
    } else commit(changes);
  }

  function duplicateSelected() {
    if (active.current || edit || !canEdit()) return;
    const picked = selectionRef.current;
    const offset = boundedOffset([24, 24], movableBounds(pickedCards(), [], new WeakMap()));
    const { changes, selected } = duplicateSelection(board, { ...picked, marks: new Set() }, offset);
    if (board.nodes.length + selected.cards.size > 2_000) {
      setNotice("This board reached its card limit.");
      return;
    }
    commit(changes, undefined, "record", { ...blankSelection(), cards: selected.cards, edges: selected.edges });
  }

  function cycleCards(direction: number) {
    if (!board.nodes.length) return;
    const index = board.nodes.findIndex((item) => item.id === focusedCard.current);
    const next = index === -1 ? (direction > 0 ? 0 : board.nodes.length - 1)
      : (index + direction + board.nodes.length) % board.nodes.length;
    selectCard(board.nodes[next], true);
  }

  function selectCard(card?: Card, reveal = false) {
    chooseSelection({ ...blankSelection(), cards: new Set(card ? [card.id] : []) });
    const api = controller.current;
    const element = card && api?.getSceneElements().find(({ customData }) => customData?.raqshCard === card.id);
    if (reveal && element) api?.scrollToContent(element, { animate: false });
  }

  function cancelEdit() {
    closeEdit(editAnchor.current);
  }

  function surface() {
    return canvas.current?.querySelector<HTMLElement>(".excalidraw");
  }

  function closeEdit(anchor?: HTMLElement | null) {
    editAnchor.current = undefined;
    draftChanged.current = false;
    setEdit(undefined);
    requestAnimationFrame(() => {
      const target = anchor?.isConnected && !anchor.matches(":disabled") ? anchor : surface();
      target?.focus({ preventScroll: true });
    });
  }

  function closePanel(id: "cards" | "agents") {
    if (id === "cards") setInspector(false);
    else setAgents(false);
    (id === "cards" ? listToggle : agentsToggle).current?.focus();
  }

  function selectTool(next: Tool) {
    if (readOnly && next !== "pan" && next !== "select") return;
    if (next === "image") {
      if (canEdit() && !active.current) chooseImage.current?.();
      return;
    }
    setTool(next);
    surface()?.focus({ preventScroll: true });
    dependency.current = undefined;
    setNotice("");
  }

  function closeDisclosure(disclosure: HTMLDetailsElement | null) {
    if (!disclosure?.open) return false;
    disclosure.open = false;
    disclosure.querySelector("summary")?.focus();
    return true;
  }

  function onBoardKey(event: KeyboardEvent<HTMLDivElement>) {
    if (event.nativeEvent.isComposing || event.defaultPrevented || edit || closeFailure || keyboardHelp || agentBrief || review || savingTemplate) return;
    const target = event.target as HTMLElement;
    if (locked.current || target.closest("input, textarea, select, [contenteditable], .agent-panel")) return;
    const nativeState = controller.current?.getAppState();
    if (nativeState?.openPopup && canvas.current?.contains(target)) return;
    const shortcut = event.key.toLowerCase();
    const consume = () => { event.preventDefault(); event.stopPropagation(); };
    if ((event.ctrlKey || event.metaKey) && !event.altKey) {
      if (shortcut === "z" || shortcut === "y" || (shortcut === "d" && selectionRef.current.cards.size)) {
        consume();
        settleScene.current?.();
        if (shortcut === "d") duplicateSelected();
        else changeHistory(shortcut === "y" || event.shiftKey);
      }
      return;
    }
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key === "Escape") {
      if (active.current || nativeState?.contextMenu || nativeState?.openPopup || nativeState?.openDialog) return;
      consume();
      if (closeDisclosure(menu.current) || closeDisclosure(moreTools.current)) return;
      if (agents) closePanel("agents");
      else if (inspector) closePanel("cards");
      else {
        if (tool === "connect") selectTool("select");
        chooseSelection(blankSelection());
        setNotice("");
      }
      return;
    }
    if (active.current) return;
    const next = tools.find((item) => item.key === shortcut || item.number === shortcut);
    if (next && !event.shiftKey) { consume(); selectTool(next.id); }
    else if (shortcut === "insert" || shortcut === "n") { consume(); addCard(); }
    else if (shortcut === "c") { consume(); selectTool("connect"); }
    else if (shortcut === "q") { consume(); setKeepTool(!keepTool); }
    else if (shortcut === "f1") { consume(); setKeyboardHelp(true); }
    else if (shortcut === "[" || shortcut === "]") { consume(); cycleCards(shortcut === "[" ? -1 : 1); }
    else if (shortcut === "enter" && (selectionRef.current.cards.size > 0 || tool === "connect")
      && canvas.current?.contains(target)) {
      consume();
      if (tool === "connect") connect(pickedCards()[0]);
      else {
        const card = pickedCards()[0];
        if (card && countSelection(selectionRef.current) === 1) editCard(card);
      }
    } else if (["+", "=", "-"].includes(shortcut)) { consume(); zoom(shortcut === "-" ? 1 / 1.1 : 1.1); }
  }

  const count = countSelection(selection);
  const typedSelected = selection.cards.size > 0 || selection.edges.size > 0;
  const card = count === 1 ? nodeIndex.get(selection.cards.values().next().value ?? "") : undefined;
  const edge = count === 1 && selection.edges.size ? board.edges.find((edge) => selection.edges.has(edge.id)) : undefined;
  const group = card && nodeIndex.get(card.parent ?? "");
  const unavailable = pending || !canEdit();
  const inspectionUnavailable = readOnly ? pending : unavailable;
  return (
    <div className="board-editor lean-editor" ref={panel} data-fixture={window.__BOARD_FIXTURE__}
      data-initial-elements={opened.nodes.length * 2 + opened.edges.length + (drawing.excalidraw?.elements.length ?? drawing.strokes.length)}
      data-semantic-revision={revision.current} data-renderer="excalidraw"
      onPointerDownCapture={(event) => {
        const target = event.target as Node;
        for (const disclosure of [menu.current, moreTools.current]) {
          if (disclosure?.open && !disclosure.contains(target)) disclosure.open = false;
        }
      }}
      onKeyDownCapture={onBoardKey}>
      <h1 className="visually-hidden" dir="auto">{info.title}</h1>
      <details ref={menu} className="board-header">
        <summary className="board-control" aria-label="Board menu" title="Board menu"><Icon name="menu" size={16} /></summary>
        <div className="board-menu">
          <button type="button" disabled={pending || readOnly} onClick={() => { closeDisclosure(menu.current); addCard(); }}><Icon name="add" size={16} />Add card</button>
          <button type="button" data-menu-history="undo" disabled={unavailable || !undoHistory.current.length}
            onClick={() => { closeDisclosure(menu.current); changeHistory(); }}><Icon name="undo" size={16} />Undo</button>
          <button type="button" disabled={unavailable || !redoHistory.current.length}
            onClick={() => { closeDisclosure(menu.current); changeHistory(true); }}><Icon name="redo" size={16} />Redo</button>
          <button type="button" disabled={unavailable || !count}
            onClick={() => { closeDisclosure(menu.current); deleteSelected(); }}>Delete selection</button>
          <button type="button" disabled={inspectionUnavailable || !selection.cards.size} onClick={() => {
            const trigger = menu.current?.querySelector("summary");
            if (!trigger) return;
            closeDisclosure(menu.current);
            openAgentBrief(trigger);
          }}>Copy agent brief</button>
          <button type="button" disabled={inspectionUnavailable} onClick={() => { closeDisclosure(menu.current); setReview("summary"); }}>Review summary…</button>
          <button type="button" disabled={unavailable} onClick={() => {
            if (active.current) return;
            closeDisclosure(menu.current);
            setSavingTemplate(true);
          }}><Icon name="board" size={16} />Save as template…</button>
          <details className="export-menu"><summary><Icon name="export" size={16} />Export</summary>
            <div>
              <button type="button" disabled={pending} onClick={() => void prepareExport("board")}>Board file…</button>
              <button type="button" disabled={pending} onClick={() => void prepareExport("png")}>PNG…</button>
              <button type="button" disabled={pending} onClick={() => void prepareExport("svg")}>SVG…</button>
            </div>
          </details>
          <button type="button" disabled={pending} onClick={() => {
            const trigger = menu.current?.querySelector("summary");
            if (!trigger) return;
            closeDisclosure(menu.current);
            onSettings(trigger);
          }}><Icon name="settings" size={16} />Settings</button>
          <button type="button" disabled={pending} onClick={() => leave("board")}><Icon name="back" size={16} />Close board</button>
        </div>
      </details>
      <p id="board-keyboard-summary" className="visually-hidden">{readOnly
        ? "Read-only board. Use the board menu to export or the Library to browse cards."
        : "Press N to add a card. Arrow keys move the selection. Enter edits the selected card or text. F1 opens all shortcuts."}</p>
      <div role="status" aria-atomic="true" className="visually-hidden">{card ? `Selected ${card.title}` : count ? `${count} selected` : ""}</div>
      <EditorSurface board={board} scene={scene} container={canvas} cardsLayer={cardsLayer} cards={cards} active={active}
        chooseImage={chooseImage}
        controller={controller} sync={settleScene} selection={selection} view={view} tool={tool} keepTool={keepTool}
        dark={dark} canEdit={canEdit} viewOnly={readOnly} readOnly={readOnly || pending || !!edit || keyboardHelp || !!closeFailure}
        onReady={() => {
          const api = controller.current;
          if (fitOnOpen && api) {
            // Frame the brief and first row so larger checklists stay legible on open.
            const firstCards = new Set(board.nodes.slice(0, 4).map((card) => cardId(card.id)));
            const elements = api.getSceneElements().filter((element) => firstCards.has(element.id));
            api.scrollToContent(elements, { fitToViewport: true, viewportZoomFactor: .92, maxZoom: 1 });
          }
          if (panel.current) panel.current.dataset.editorReady = "true";
        }} onView={setZoomPercent} onTool={setTool} onSelection={chooseSelection} onEditCard={editCard} onConnect={(card) => {
          selectCard(card);
          connect(card);
        }} onSettle={() => { if (remoteNeeded.current) scheduleRemote(); }} onNotice={setNotice}
        onCommit={(changes, next, selected) => commit(changes, next, "record", selected)} />
      <div className="lean-cards" aria-hidden="true" ref={cardsLayer}>
        {board.nodes.map((item) => (
          <div key={item.id} dir="auto" className="lean-card" data-card-id={item.id}
            data-kind={item.kind} data-status={item.status} data-priority={item.priority} data-dropped={item.dropped}
            data-badge={item.dropped ? "Dropped" : statuses[item.status]}
            data-selected={selection.cards.has(item.id)}
            ref={(element) => { if (element) cards.current.set(item.id, element); else cards.current.delete(item.id); }}
            style={{ left: item.x, top: item.y, width: item.width, height: item.height }}>
            <span className="card-title">{item.title}</span>
          </div>
        ))}
      </div>
      {!board.nodes.length && !scene.elements.length && <div className="lean-empty">
        <strong>{brand.displayName}</strong>
        <p>{readOnly ? "This board is empty." : "Draw here. Your plan starts on the board."}</p>
        {!readOnly && <small>Press N to add a card, or pick a tool to sketch and write.</small>}
      </div>}
      {!readOnly && <div className="lean-toolbar" role="toolbar" aria-label="Board tools">
        <button type="button" aria-pressed={keepTool} onClick={() => setKeepTool(!keepTool)}
          aria-label="Keep selected tool active" title="Keep selected tool active after drawing (Q)">
          <Icon name={keepTool ? "lock" : "unlock"} size={16} />
        </button>
        <span className="tool-divider" aria-hidden="true" />
        {tools.map(({ id, label, key, number }) => <button key={id} type="button" data-tool={id}
          disabled={pending} aria-pressed={tool === id} aria-label={label}
          title={key ? `${label} (${key.toUpperCase()}${number ? ` or ${number}` : ""})` : label}
          onClick={() => selectTool(id)}>
          <Icon name={id} size={16} />{number && <span className="tool-key" aria-hidden="true">{number}</span>}
        </button>)}
        <span className="tool-divider" aria-hidden="true" />
        <details ref={moreTools} className="more-tools">
          <summary aria-label="More tools" title="More tools"><Icon name="more" size={16} /></summary>
          <div className="board-menu">
            <button type="button" data-tool="connect" disabled={pending} aria-pressed={tool === "connect"} title="Dependency (C)"
              onClick={() => { closeDisclosure(moreTools.current); selectTool("connect"); }}>
              <Icon name="connect" size={16} />Dependency
            </button>
            <button type="button" data-tool="frame" disabled={pending} aria-pressed={tool === "frame"}
              onClick={() => { closeDisclosure(moreTools.current); selectTool("frame"); }}>
              <Icon name="rectangle" size={16} />Frame
            </button>
            <button type="button" data-tool="laser" disabled={pending} aria-pressed={tool === "laser"}
              onClick={() => { closeDisclosure(moreTools.current); selectTool("laser"); }}>
              <Icon name="pen" size={16} />Laser pointer
            </button>
            <button type="button" data-drawing-properties disabled={pending} onClick={() => {
              closeDisclosure(moreTools.current);
              const api = controller.current;
              if (api) api.updateScene({ appState: { openMenu: api.getAppState().openMenu === "shape" ? null : "shape" } });
            }}><Icon name="more" size={16} />Drawing properties</button>
            <button type="button" data-drawing-library disabled={pending} onClick={() => {
              closeDisclosure(moreTools.current);
              controller.current?.toggleSidebar({ name: "default", tab: "library" });
            }}><Icon name="library" size={16} />Drawing library</button>
            <button type="button" data-mermaid disabled={pending} onClick={() => {
              closeDisclosure(moreTools.current);
              controller.current?.updateScene({ appState: { openDialog: { name: "ttd", tab: "mermaid" } } });
            }}><Icon name="connect" size={16} />Mermaid diagram</button>
          </div>
        </details>
      </div>}
      <div className="lean-view">
        <div className="lean-zoom board-control" role="group" aria-label="Canvas view">
          <button type="button" onClick={() => zoom(1 / 1.1)} aria-label="Zoom out" title="Zoom out"><Icon name="minus" size={16} /></button>
          <button type="button" onClick={resetView} title="Reset view" aria-label={`Reset view, zoom ${zoomPercent}%`}>{zoomPercent}%</button>
          <button className="zoom-in-button" type="button" onClick={() => zoom(1.1)} aria-label="Zoom in" title="Zoom in"><Icon name="add" size={16} /></button>
        </div>
        <div className="lean-history board-control" role="group" aria-label="Board history">
          <button type="button" data-history="undo" disabled={unavailable || !undoHistory.current.length} onClick={() => changeHistory()} title="Undo (Ctrl/Cmd+Z)">
            <Icon name="undo" size={16} /><span className="visually-hidden">Undo</span>
          </button>
          <button type="button" data-history="redo" disabled={unavailable || !redoHistory.current.length} onClick={() => changeHistory(true)} title="Redo (Ctrl/Cmd+Shift+Z)">
            <Icon name="redo" size={16} /><span className="visually-hidden">Redo</span>
          </button>
        </div>
      </div>
      <button className="lean-help board-control" type="button" onClick={() => setKeyboardHelp(true)} title="Shortcuts">
        <Icon name="help" size={16} /><span className="visually-hidden">Shortcuts</span>
      </button>
      <div className="lean-board-actions" role="group" aria-label="Board panels and export">
        <button ref={listToggle} className="board-control" type="button" aria-expanded={inspector} aria-controls={inspector ? "board-card-list" : undefined}
          onClick={() => {
            if (inspector) closePanel("cards");
            else {
              setAgents(false);
              setInspector(true);
              requestAnimationFrame(() => {
                (list.current?.querySelector<HTMLElement>("[tabindex='0']")
                  ?? panel.current?.querySelector<HTMLButtonElement>(".lean-inspector header button"))?.focus();
              });
            }
          }}><Icon name="library" size={16} />Library</button>
      </div>
        <button ref={agentsToggle} className="lean-presence" type="button" title={saveState.message}
          aria-expanded={agents} aria-controls={agents ? "board-agents" : undefined}
          onClick={() => {
            if (agents) closePanel("agents");
            else {
              setInspector(false);
              setAgents(true);
              requestAnimationFrame(() => panel.current?.querySelector<HTMLButtonElement>(".agent-panel header button")?.focus());
            }
          }}><span aria-hidden="true" />Agents</button>
      {agents && <AgentPanel scope={scope} readOnly={readOnly} onClose={() => closePanel("agents")} />}
      {!agents && (inspector || typedSelected) && <div className="lean-shelf">
      {inspector && <aside id="board-card-list" className="lean-inspector" aria-label="Card list">
        <header><h2>Cards</h2><button type="button" title="Close cards" aria-label="Close cards" onClick={() => closePanel("cards")}><Icon name="close" size={16} /></button></header>
        {board.nodes.length === 0 && <p>No cards yet.</p>}
        <ol ref={list} onKeyDown={(event) => {
          if (!["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
          const buttons = Array.from(event.currentTarget.querySelectorAll("button"));
          const start = buttons.indexOf(event.target as HTMLButtonElement);
          if (start < 0) return;
          event.preventDefault();
          const index = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1
            : (start + (event.key === "ArrowUp" ? -1 : 1) + buttons.length) % buttons.length;
          const item = board.nodes[index];
          if (item) selectCard(item, true);
          buttons[index]?.focus();
        }}>{board.nodes.map((item, index) => (
          <li key={item.id}><button dir="auto" type="button" data-status={item.status} aria-pressed={selection.cards.has(item.id)}
            tabIndex={(card ? card.id === item.id : index === 0) ? 0 : -1}
            onClick={() => { selectCard(item, true); if (tool === "connect") connect(item); }}>{item.title}</button></li>
        ))}</ol>
      </aside>}
      {typedSelected && <aside className="lean-selection" aria-label="Selection">
        {card && <>
        <strong dir="auto">{card.title}</strong>
        <small>{kinds[card.kind]} · {statuses[card.status]} · {priorities[card.priority]}{group && ` · ${group.title}`}</small>
        {card.kind === "task" && <small>Status source {card.statusSource ? "paired client" : "local editor"}</small>}
        {readOnly && card.description && <p dir="auto" className="read-only-card-description">{card.description}</p>}
        <div>
          <button type="button" disabled={unavailable} onClick={() => editCard(card)}>Edit card</button>
          <button type="button" disabled={inspectionUnavailable} onClick={() => setReview(card)}>Verification…</button>
          <button type="button" disabled={unavailable} onClick={() => commit([setNode({ ...card, dropped: !card.dropped })])}>{card.dropped ? "Restore" : "Drop"}</button>
          <button type="button" disabled={unavailable} onClick={() => reorder(card, -1)}>Move earlier</button>
          <button type="button" disabled={unavailable} onClick={() => reorder(card, 1)}>Move later</button>
        </div>
        {board.edges.filter((edge) => edge.from === card.id || edge.to === card.id).map((edge) => (
          <div key={edge.id}>
            <span dir="auto">{edge.from === card.id ? "Required by " : "Requires "}{board.nodes.find((item) => item.id === (edge.from === card.id ? edge.to : edge.from))?.title}</span>
            <button type="button" disabled={unavailable} onClick={() => commit([{ type: "removeEdge", id: edge.id }])}>Remove link</button>
          </div>
        ))}
        </>}
        {edge && <strong dir="auto">{nodeIndex.get(edge.from)?.title} → {nodeIndex.get(edge.to)?.title}</strong>}
        {count > 1 && <strong>{count} objects selected</strong>}
        <div>
          <button type="button" disabled={unavailable || !selection.cards.size}
            onClick={duplicateSelected}>Duplicate</button>
          <button type="button" disabled={inspectionUnavailable || !selection.cards.size}
            onClick={(event) => openAgentBrief(event.currentTarget)}>Copy agent brief</button>
          <button type="button" disabled={unavailable} onClick={deleteSelected}>Delete</button>
        </div>
      </aside>}
      </div>}
      {agentBrief && <AgentBriefDialog brief={agentBrief} close={closeAgentBrief} />}
      {review && <VerificationDialog scope={scope} readOnly={readOnly} card={review === "summary" ? undefined : review}
        cards={board.nodes} boardTitle={info.title} onClose={() => setReview(undefined)} />}
      {savingTemplate && <SaveBoardTemplate scope={scope} onClose={closeTemplateCapture}
        onSaved={() => { setNotice("Template saved."); closeTemplateCapture(); }} />}
      {keyboardHelp && <Modal title="Board shortcuts" cancel={() => setKeyboardHelp(false)}>
        <h2>Board shortcuts</h2>
        <dl className="board-shortcuts">
          <dt>V / 1</dt><dd>Selection. Drag an empty area to select objects, or Shift-click to add and remove objects.</dd>
          <dt>Arrow keys</dt><dd>Move the selection. Hold Shift for larger steps.</dd>
          <dt>[ / ]</dt><dd>Select the previous or next card.</dd>
          <dt>Enter / double-click</dt><dd>Edit a card or existing board text. In Dependency mode, Enter links cards.</dd>
          <dt>N / Insert</dt><dd>Add a card.</dd>
          <dt>C</dt><dd>Dependency tool.</dd>
          <dt>Ctrl / Cmd + A</dt><dd>Select all objects.</dd>
          <dt>Ctrl / Cmd + D</dt><dd>Duplicate the selection.</dd>
          <dt>Delete / Backspace</dt><dd>Delete the selection.</dd>
          <dt>Plus / minus</dt><dd>Zoom in or out.</dd>
          <dt>Ctrl / Cmd + Z</dt><dd>Undo the last board edit.</dd>
          <dt>Ctrl / Cmd + Shift + Z</dt><dd>Redo. Ctrl / Cmd + Y also works.</dd>
          <dt>Ctrl / Cmd + Enter</dt><dd>Save the open card edit.</dd>
          <dt>Escape</dt><dd>Cancel a gesture or close the active panel.</dd>
        </dl>
        <button type="button" data-initial-focus onClick={() => setKeyboardHelp(false)}>Close shortcuts</button>
      </Modal>}
      {edit && <Modal title={edit.fresh ? "Add card" : "Edit card"} cancel={cancelEdit}>
        <h2>{edit.fresh ? "Add card" : "Edit card"}</h2>
        {edit.review && <p role="status">{edit.review}</p>}
        <form className="lean-edit" onSubmit={enterEdit} onChange={() => { draftChanged.current = true; }}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || event.nativeEvent.isComposing || (!event.ctrlKey && !event.metaKey)) return;
            event.preventDefault();
            event.currentTarget.requestSubmit();
          }}>
        <label>Title
          <textarea name="title" dir="auto" data-initial-focus required
            defaultValue={edit.card.title} maxLength={512} />
        </label>
          <label>Description<textarea name="description" dir="auto" defaultValue={edit.card.description} maxLength={4096} /></label>
          <div className="edit-fields">
            <label>Type<select name="kind" defaultValue={edit.card.kind}>{choices(kinds)}</select></label>
            <label>Status<select name="status" defaultValue={edit.card.status}>{choices(statuses)}</select></label>
            <label>Priority<select name="priority" defaultValue={edit.card.priority}>{choices(priorities)}</select></label>
            <label>X position<input name="x" type="number" min={-100000} max={100000} step="any" required defaultValue={edit.card.x} /></label>
            <label>Y position<input name="y" type="number" min={-100000} max={100000} step="any" required defaultValue={edit.card.y} /></label>
            <label>Width<input name="width" type="number" min={48} max={4096} step="any" required defaultValue={edit.card.width} /></label>
            <label>Height<input name="height" type="number" min={32} max={4096} step="any" required defaultValue={edit.card.height} /></label>
            <label>Group<select name="parent" defaultValue={edit.card.parent ?? ""}>
              <option value="">None</option>
              {board.nodes.filter((item) => item.kind === "group" && item.id !== edit.card.id).map((item) => (
                <option key={item.id} value={item.id}>{item.title}</option>
              ))}
            </select></label>
          </div>
        <div className="dialog-actions">
          {remoteBusy.current && <span role="status">Syncing board…</span>}
          {readOnly && <button type="button" onClick={(event) => onLicence(event.currentTarget)}>Manage licence</button>}
          <button type="button" onClick={cancelEdit}>Cancel</button>
          <button type="submit" disabled={unavailable}>{edit.fresh ? "Create card" : "Save card"}</button>
        </div>
        </form>
      </Modal>}
      <div className="lean-status" data-visible={!!(readOnly || notice || failed.current || syncFailure || saveState.failed || saveState.pending)}>
        {readOnly && <div><span>Read-only board</span>{" "}<button type="button" onClick={(event) => onLicence(event.currentTarget)}>Manage licence</button></div>}
        {notice ? <output data-card-save="">{notice}</output> : <span className="visually-hidden">Revision {revision.current}</span>}
        <output data-drawing-save="" className={saveState.failed || saveState.pending ? undefined : "visually-hidden"}>{saveState.message}</output>
        {syncFailure && <button type="button" disabled={pending} onClick={scheduleRemote}>Refresh board</button>}
        {failed.current && <div>{(unknownWrite() || ["transport", "storage"].includes(failed.current.code)
          || failed.current.submission.draft || failed.current.code === "revision_conflict") &&
          <button type="button" disabled={pending || remoteBusy.current || readOnly} onClick={recoverEdit}>
            {["transport", "storage"].includes(failed.current.code) ? "Retry card change" : unknownWrite() ? "Refresh board state"
              : failed.current.submission.draft ? "Review card change" : "Reapply board change"}
          </button>}
          <button type="button" disabled={pending || remoteBusy.current} onClick={() => void dismissEdit()}>Dismiss card change</button></div>}
        {saveState.failed && <button type="button" disabled={pending || readOnly} onClick={() => void saver.flush().catch(() => {})}>Retry drawing save</button>}
      </div>
      {closeFailure && <Modal title={closeFailure.intent === "restart" ? "Could not restart" : "Could not close board"}
        className="lean-close" cancel={() => void keepEditing()} role="alertdialog">
        <p>{closeFailure.message}</p>
        <button type="button" onClick={() => leave(closeFailure.intent)}>{closeFailure.intent === "restart" ? "Retry restart" : "Retry close"}</button>
        <button type="button" data-initial-focus disabled={pending} onClick={() => void keepEditing()}>{readOnly ? "Return to board" : "Keep editing"}</button>
        <button type="button" onClick={() => leave(closeFailure.intent, true)}>Discard pending changes</button>
      </Modal>}
    </div>
  );
}
