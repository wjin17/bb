import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type TouchEvent as ReactTouchEvent,
} from "react";
import "@xterm/xterm/css/xterm.css";
import * as PopoverPrimitive from "@radix-ui/react-popover";
import type {
  IBuffer,
  IDisposable,
  ITerminalAddon,
  ITheme,
  Terminal as XTermTerminal,
} from "@xterm/xterm";
import type { FitAddon } from "@xterm/addon-fit";
import { TERMINAL_DATA_MAX_BYTES } from "@bb/domain";
import type {
  TerminalServerMessage,
  TerminalSession,
} from "@bb/server-contract";
import { useAppThemeEpoch } from "@/hooks/useAppTheme";
import { usePreferredTheme } from "@/hooks/useTheme";
import type { MarkdownPreviewLinkHandler } from "@/components/ui/markdown-link";
import { openUrlInExternalBrowser } from "@/lib/url-open-routing";
import { useAppNavigationHost } from "@/lib/app-navigation-host";
import type { MessageProseSelection } from "@/components/thread/timeline/SelectableMessageProse.js";
import { TimelineSelectionMenu } from "@/components/thread/timeline/TimelineSelectionMenu.js";
import { copyToClipboardWithToast } from "@/lib/clipboard";
import { appToast } from "@/components/ui/app-toast";
import { usePortalScopeProps } from "@/lib/portal-scope";
import { buildTerminalWebSocketUrl } from "./terminal-websocket-url";
import { TerminalWebSocketTransport } from "@bb/client-core";

export const TERMINAL_FONT_FAMILY =
  '"JetBrainsMono Nerd Font Mono", "MesloLGS NF", "Symbols Nerd Font Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace';
export const TERMINAL_UNICODE_VERSION = "11";
export const TERMINAL_ALLOW_PROPOSED_API = true;
const TERMINAL_SELECTION_DRAG_DIRECTION_THRESHOLD_PX = 4;
const TERMINAL_TOUCH_TAP_MOVEMENT_THRESHOLD_PX = 10;
const TERMINAL_TOUCH_LONG_PRESS_DELAY_MS = 450;
const TERMINAL_TOUCH_SELECTION_MENU_CLEARANCE_PX = 28;
const TERMINAL_TOUCH_SELECTION_MENU_MIN_TOP_SPACE_PX = 48;
const TERMINAL_SOFTWARE_KEYBOARD_MIN_HEIGHT_PX = 100;
const TERMINAL_TOUCH_FOCUS_MAX_DURATION_MS = 700;
const TERMINAL_TOUCH_FOCUS_MOVEMENT_THRESHOLD_PX = 10;

type TerminalFitScheduler = () => void;

interface ShouldFocusTerminalAfterAsyncMountArgs {
  currentFocusIsAvailable: boolean;
  hasExplicitFocusRequest: boolean;
  focusMovedDuringMount: boolean;
  isPanelOpen: boolean;
}

export function shouldFocusTerminalAfterAsyncMount({
  currentFocusIsAvailable,
  hasExplicitFocusRequest,
  focusMovedDuringMount,
  isPanelOpen,
}: ShouldFocusTerminalAfterAsyncMountArgs): boolean {
  if (!isPanelOpen) {
    return false;
  }
  if (focusMovedDuringMount && currentFocusIsAvailable) {
    return false;
  }
  return hasExplicitFocusRequest || !currentFocusIsAvailable;
}

interface WebglRendererAddon extends ITerminalAddon {
  onContextLoss: (listener: () => void) => IDisposable;
}

type TerminalAddonLoader = Pick<XTermTerminal, "loadAddon">;
interface TerminalWebglAddonModule {
  WebglAddon: new () => WebglRendererAddon;
}
type TerminalWebglAddonImporter = () => Promise<TerminalWebglAddonModule>;

export async function loadOptionalTerminalWebglAddon(
  importAddon: TerminalWebglAddonImporter,
): Promise<TerminalWebglAddonModule | null> {
  try {
    return await importAddon();
  } catch {
    return null;
  }
}

export function loadTerminalWebglRenderer(
  terminal: TerminalAddonLoader,
  createAddon: () => WebglRendererAddon,
): boolean {
  let addon: WebglRendererAddon | null = null;
  let contextLossDisposable: IDisposable | null = null;
  try {
    addon = createAddon();
    contextLossDisposable = addon.onContextLoss(() => {
      contextLossDisposable?.dispose();
      addon?.dispose();
    });
    terminal.loadAddon(addon);
    return true;
  } catch {
    contextLossDisposable?.dispose();
    addon?.dispose();
    return false;
  }
}

interface TerminalSelectionAnchorPoint {
  x: number;
  y: number;
}

interface TerminalTouchPoint extends TerminalSelectionAnchorPoint {
  identifier: number;
}

interface TerminalTouchFocusGesture {
  identifier: number;
  maximumMovementPx: number;
  startedAt: number;
  startPoint: TerminalSelectionAnchorPoint;
}

interface FocusTerminalFromTouchReleaseArgs {
  changedTouches: readonly TerminalTouchPoint[];
  focus: () => void;
  gesture: TerminalTouchFocusGesture | null;
  handledByPointerEvents: boolean;
  releasedAt: number;
  remainingTouchCount: number;
}

function terminalTouchMovement(
  startPoint: TerminalSelectionAnchorPoint,
  currentPoint: TerminalSelectionAnchorPoint,
): number {
  return Math.hypot(
    currentPoint.x - startPoint.x,
    currentPoint.y - startPoint.y,
  );
}

export function startTerminalTouchFocusGesture(
  touches: readonly TerminalTouchPoint[],
  startedAt: number,
): TerminalTouchFocusGesture | null {
  const touch = touches.length === 1 ? touches[0] : undefined;
  if (touch === undefined) {
    return null;
  }
  return {
    identifier: touch.identifier,
    maximumMovementPx: 0,
    startedAt,
    startPoint: { x: touch.x, y: touch.y },
  };
}

export function updateTerminalTouchFocusGesture(
  gesture: TerminalTouchFocusGesture | null,
  touches: readonly TerminalTouchPoint[],
): TerminalTouchFocusGesture | null {
  const touch = touches.length === 1 ? touches[0] : undefined;
  if (
    gesture === null ||
    touch === undefined ||
    touch.identifier !== gesture.identifier
  ) {
    return null;
  }
  return {
    ...gesture,
    maximumMovementPx: Math.max(
      gesture.maximumMovementPx,
      terminalTouchMovement(gesture.startPoint, touch),
    ),
  };
}

export function focusTerminalFromTouchRelease({
  changedTouches,
  focus,
  gesture,
  handledByPointerEvents,
  releasedAt,
  remainingTouchCount,
}: FocusTerminalFromTouchReleaseArgs): boolean {
  if (handledByPointerEvents || remainingTouchCount !== 0) {
    return false;
  }
  const completedGesture = updateTerminalTouchFocusGesture(
    gesture,
    changedTouches,
  );
  if (completedGesture === null) {
    return false;
  }
  const duration = releasedAt - completedGesture.startedAt;
  if (
    duration < 0 ||
    duration >= TERMINAL_TOUCH_FOCUS_MAX_DURATION_MS ||
    completedGesture.maximumMovementPx >
      TERMINAL_TOUCH_FOCUS_MOVEMENT_THRESHOLD_PX
  ) {
    return false;
  }
  focus();
  return true;
}

export function shouldStartTerminalTouchPointerGesture(
  activePointerId: number | null,
  isPrimary: boolean,
): boolean {
  return activePointerId === null && isPrimary;
}

function terminalTouchPoints(
  touches: ReactTouchEvent<HTMLDivElement>["touches"],
): TerminalTouchPoint[] {
  return Array.from(touches, (touch) => ({
    identifier: touch.identifier,
    x: touch.clientX,
    y: touch.clientY,
  }));
}

interface TerminalSelectionAnchor {
  point: TerminalSelectionAnchorPoint;
  side: "top" | "bottom";
}

interface TerminalBufferCellPosition {
  column: number;
  row: number;
}

interface TerminalBufferCellRange {
  end: TerminalBufferCellPosition;
  start: TerminalBufferCellPosition;
}

interface TerminalSelectionHandlePoint {
  cellHeight: number;
  x: number;
  y: number;
}

interface TerminalSelectionHandles {
  end: TerminalSelectionHandlePoint;
  start: TerminalSelectionHandlePoint;
}

type TerminalSelectionHandle = "end" | "start";

interface TerminalSelectionHandleDrag {
  handle: TerminalSelectionHandle;
  pointerId: number;
}

interface TerminalSelectionHandleMove {
  handle: TerminalSelectionHandle;
  range: TerminalBufferCellRange;
}

type TerminalTouchTapAction =
  | "dismiss-selection"
  | "focus"
  | "open-url"
  | "show-paste";

interface ResolveTerminalTouchTapActionArgs {
  hasSelection: boolean;
  isKeyboardVisible: boolean;
  isUrl: boolean;
}

interface TerminalSoftwareKeyboardVisibilityArgs {
  layoutViewportHeight: number;
  visualViewportHeight: number;
  visualViewportOffsetTop: number;
}

interface TerminalScreenPointArgs {
  clientX: number;
  clientY: number;
  cols: number;
  rows: number;
  screenRect: Pick<
    DOMRect,
    "bottom" | "height" | "left" | "right" | "top" | "width"
  >;
  viewportY: number;
}

interface TerminalCursorScreenPointArgs {
  baseY: number;
  cols: number;
  cursorX: number;
  cursorY: number;
  rows: number;
  screenRect: Pick<DOMRect, "height" | "left" | "top" | "width">;
  viewportY: number;
}

interface TerminalSelectionRange {
  column: number;
  length: number;
  row: number;
}

interface TerminalSelectionHandlePointArgs {
  containerRect: Pick<DOMRect, "left" | "top">;
  edge: TerminalSelectionHandle;
  position: TerminalBufferCellPosition;
  screenRect: Pick<DOMRect, "height" | "left" | "top" | "width">;
  terminal: Pick<XTermTerminal, "cols" | "rows"> & {
    buffer: { active: Pick<IBuffer, "viewportY"> };
  };
}

interface TerminalTouchSelectionRectArgs {
  range: TerminalBufferCellRange;
  screenRect: Pick<DOMRect, "height" | "left" | "top" | "width">;
  terminal: Pick<XTermTerminal, "cols" | "rows"> & {
    buffer: { active: Pick<IBuffer, "viewportY"> };
  };
}

interface TerminalTouchSelectionRect {
  bottom: number;
  height: number;
  left: number;
  right: number;
  top: number;
  width: number;
}

interface HasVisibleTerminalSizeArgs {
  containerElement: HTMLElement;
  entries?: readonly ResizeObserverEntry[];
}

function readResolvedCssColor(
  probe: HTMLElement,
  varName: string,
): string | undefined {
  const raw = getComputedStyle(document.documentElement)
    .getPropertyValue(varName)
    .trim();
  if (!raw) {
    return undefined;
  }
  probe.style.color = raw;
  return getComputedStyle(probe).color;
}

type TerminalCssColorReader = (name: string) => string | undefined;

export function buildTerminalThemeFromCssColors(
  get: TerminalCssColorReader,
): ITheme {
  return {
    background: get("--sidebar"),
    foreground: get("--foreground"),
    cursor: get("--foreground"),
    cursorAccent: get("--sidebar"),
    selectionBackground: get("--muted"),
    black: get("--ansi-0"),
    red: get("--ansi-1"),
    green: get("--ansi-2"),
    yellow: get("--ansi-3"),
    blue: get("--ansi-4"),
    magenta: get("--ansi-5"),
    cyan: get("--ansi-6"),
    white: get("--ansi-7"),
    brightBlack: get("--ansi-8"),
    brightRed: get("--ansi-9"),
    brightGreen: get("--ansi-10"),
    brightYellow: get("--ansi-11"),
    brightBlue: get("--ansi-12"),
    brightMagenta: get("--ansi-13"),
    brightCyan: get("--ansi-14"),
    brightWhite: get("--ansi-15"),
  };
}

function buildTerminalTheme(): ITheme {
  if (typeof document === "undefined") {
    return {};
  }
  const probe = document.createElement("span");
  probe.style.position = "absolute";
  probe.style.visibility = "hidden";
  probe.style.pointerEvents = "none";
  document.body.appendChild(probe);
  const get = (name: string) => readResolvedCssColor(probe, name);
  const theme = buildTerminalThemeFromCssColors(get);
  probe.remove();
  return theme;
}

interface ThreadTerminalViewProps {
  autoFocus: boolean;
  isPanelOpen: boolean;
  onAutoFocusHandled?: () => void;
  onOpenLink?: MarkdownPreviewLinkHandler;
  onSelectionAddToChat?: (text: string) => void;
  onSessionChange?: (session: TerminalSession) => void;
  onTitleChange?: TerminalTitleChangeHandler;
  onUserInput?: () => void;
  session: TerminalSession;
}

type TerminalTitleChangeHandler = (title: string) => void;

interface WriteTerminalStatusArgs {
  terminal: XTermTerminal;
  text: string;
}

interface WriteTerminalSessionStatusNoticeArgs {
  lastNotice: TerminalSessionStatusNoticeRef;
  session: TerminalSession;
  terminal: XTermTerminal;
}

interface TerminalOutputWriteArgs {
  data: string | Uint8Array;
  isReplay: boolean;
  replayWriteState: TerminalReplayWriteState;
  terminal: XTermTerminal;
}

interface ForwardTerminalDataArgs {
  data: string;
  onInput: (dataBase64: string) => void;
  onUserInput?: () => void;
  replayWriteState: TerminalReplayWriteState;
  sessionStatus: TerminalSession["status"];
}

interface OpenTerminalWebLinkArgs {
  event: MouseEvent;
  onOpenLink: MarkdownPreviewLinkHandler;
  uri: string;
}

interface TerminalReplayWriteState {
  suppressedWriteCount: number;
}

type TerminalSessionStatusNotice = "disconnected" | "exited";
type TerminalSessionStatusNoticeRef = {
  current: TerminalSessionStatusNotice | null;
};

interface HandleTerminalServerMessageArgs {
  message: TerminalServerMessage;
  onSessionChange?: (session: TerminalSession) => void;
  replayNextSeq: number | null;
  replayWriteState: TerminalReplayWriteState;
  setReplayNextSeq: (nextSeq: number) => void;
  terminal: XTermTerminal;
}

function encodeBytesBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
}

export function encodeTerminalInputChunks(value: string): string[] {
  const bytes = new TextEncoder().encode(value);
  const chunks: string[] = [];
  for (
    let offset = 0;
    offset < bytes.byteLength;
    offset += TERMINAL_DATA_MAX_BYTES
  ) {
    chunks.push(
      encodeBytesBase64(
        bytes.subarray(
          offset,
          Math.min(offset + TERMINAL_DATA_MAX_BYTES, bytes.byteLength),
        ),
      ),
    );
  }
  return chunks;
}

export function forwardTerminalData({
  data,
  onInput,
  onUserInput,
  replayWriteState,
  sessionStatus,
}: ForwardTerminalDataArgs): void {
  // xterm emits terminal protocol replies (for example, cursor-position
  // reports) through onData alongside user input. Replaying historical output
  // can generate those replies again, so never forward onData while a replay
  // write is still being parsed.
  if (
    replayWriteState.suppressedWriteCount > 0 ||
    sessionStatus !== "running"
  ) {
    return;
  }

  onUserInput?.();
  for (const dataBase64 of encodeTerminalInputChunks(data)) {
    onInput(dataBase64);
  }
}

export function decodeTerminalOutputBytes(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

function hasVisibleTerminalSize({
  containerElement,
  entries,
}: HasVisibleTerminalSizeArgs): boolean {
  const entry = entries?.[0];
  const width = entry?.contentRect.width ?? containerElement.clientWidth;
  const height = entry?.contentRect.height ?? containerElement.clientHeight;
  return width > 0 && height > 0;
}

function terminalSelectionAnchorPointFromEvent(
  event: Pick<MouseEvent, "clientX" | "clientY">,
): TerminalSelectionAnchorPoint | null {
  if (!Number.isFinite(event.clientX) || !Number.isFinite(event.clientY)) {
    return null;
  }
  return { x: event.clientX, y: event.clientY };
}

function terminalSelectionAnchorFromPointerRelease(
  startPoint: TerminalSelectionAnchorPoint | null,
  releaseEvent: Pick<MouseEvent, "clientX" | "clientY">,
): TerminalSelectionAnchor | null {
  const releasePoint = terminalSelectionAnchorPointFromEvent(releaseEvent);
  if (releasePoint === null) {
    return null;
  }

  return {
    point: releasePoint,
    side:
      startPoint !== null &&
      releasePoint.y - startPoint.y >
        TERMINAL_SELECTION_DRAG_DIRECTION_THRESHOLD_PX
        ? "bottom"
        : "top",
  };
}

export function terminalBufferCellFromScreenPoint({
  clientX,
  clientY,
  cols,
  rows,
  screenRect,
  viewportY,
}: TerminalScreenPointArgs): TerminalBufferCellPosition | null {
  if (
    cols <= 0 ||
    rows <= 0 ||
    screenRect.width <= 0 ||
    screenRect.height <= 0 ||
    clientX < screenRect.left ||
    clientX > screenRect.right ||
    clientY < screenRect.top ||
    clientY > screenRect.bottom
  ) {
    return null;
  }

  return {
    column: Math.min(
      cols - 1,
      Math.floor(((clientX - screenRect.left) / screenRect.width) * cols),
    ),
    row:
      viewportY +
      Math.min(
        rows - 1,
        Math.floor(((clientY - screenRect.top) / screenRect.height) * rows),
      ),
  };
}

export function terminalCursorScreenPoint({
  baseY,
  cols,
  cursorX,
  cursorY,
  rows,
  screenRect,
  viewportY,
}: TerminalCursorScreenPointArgs): TerminalSelectionAnchorPoint | null {
  const viewportRow = baseY + cursorY - viewportY;
  if (
    cols <= 0 ||
    rows <= 0 ||
    screenRect.width <= 0 ||
    screenRect.height <= 0 ||
    viewportRow < 0 ||
    viewportRow >= rows
  ) {
    return null;
  }

  const column = Math.min(cols - 1, Math.max(0, cursorX));
  return {
    x: screenRect.left + ((column + 0.5) / cols) * screenRect.width,
    y: screenRect.top + (viewportRow / rows) * screenRect.height,
  };
}

export function terminalSelectionRangeFromCells(
  first: TerminalBufferCellPosition,
  second: TerminalBufferCellPosition,
  cols: number,
): TerminalSelectionRange {
  const firstOffset = first.row * cols + first.column;
  const secondOffset = second.row * cols + second.column;
  const start = firstOffset <= secondOffset ? first : second;

  return {
    column: start.column,
    length: Math.abs(secondOffset - firstOffset) + 1,
    row: start.row,
  };
}

function compareTerminalBufferCells(
  first: TerminalBufferCellPosition,
  second: TerminalBufferCellPosition,
  cols: number,
): number {
  return first.row * cols + first.column - (second.row * cols + second.column);
}

export function terminalWordRangeAtCell(
  buffer: IBuffer,
  cols: number,
  position: TerminalBufferCellPosition,
): TerminalBufferCellRange | null {
  let firstRow = position.row;
  while (firstRow > 0 && buffer.getLine(firstRow)?.isWrapped) {
    firstRow -= 1;
  }

  let lastRow = position.row;
  while (
    lastRow + 1 < buffer.length &&
    buffer.getLine(lastRow + 1)?.isWrapped
  ) {
    lastRow += 1;
  }

  const cells: Array<{
    isWhitespace: boolean;
    position: TerminalBufferCellPosition;
  }> = [];
  let targetIndex = -1;
  for (let row = firstRow; row <= lastRow; row += 1) {
    const line = buffer.getLine(row);
    if (!line) {
      continue;
    }
    for (let column = 0; column < Math.min(cols, line.length); column += 1) {
      const cell = line.getCell(column);
      if (!cell || cell.getWidth() === 0) {
        continue;
      }
      if (
        row === position.row &&
        (column === position.column ||
          (cell.getWidth() === 2 && column + 1 === position.column))
      ) {
        targetIndex = cells.length;
      }
      cells.push({
        isWhitespace: (cell.getChars() || " ").trim().length === 0,
        position: { column, row },
      });
    }
  }

  if (targetIndex < 0 || cells[targetIndex]?.isWhitespace) {
    return null;
  }

  let startIndex = targetIndex;
  while (startIndex > 0 && !cells[startIndex - 1]?.isWhitespace) {
    startIndex -= 1;
  }
  let endIndex = targetIndex;
  while (endIndex + 1 < cells.length && !cells[endIndex + 1]?.isWhitespace) {
    endIndex += 1;
  }

  const start = cells[startIndex]?.position;
  const end = cells[endIndex]?.position;
  return start && end ? { end, start } : null;
}

export function terminalSelectionHandlePoint({
  containerRect,
  edge,
  position,
  screenRect,
  terminal,
}: TerminalSelectionHandlePointArgs): TerminalSelectionHandlePoint | null {
  const viewportRow = position.row - terminal.buffer.active.viewportY;
  if (
    viewportRow < 0 ||
    viewportRow >= terminal.rows ||
    terminal.cols <= 0 ||
    terminal.rows <= 0
  ) {
    return null;
  }

  const boundaryColumn =
    edge === "start" ? position.column : position.column + 1;
  return {
    cellHeight: screenRect.height / terminal.rows,
    x:
      screenRect.left -
      containerRect.left +
      (boundaryColumn / terminal.cols) * screenRect.width,
    y:
      screenRect.top -
      containerRect.top +
      (viewportRow / terminal.rows) * screenRect.height,
  };
}

export function moveTerminalSelectionHandle(
  handle: TerminalSelectionHandle,
  range: TerminalBufferCellRange,
  next: TerminalBufferCellPosition,
  cols: number,
): TerminalSelectionHandleMove {
  if (handle === "start") {
    if (compareTerminalBufferCells(next, range.end, cols) <= 0) {
      return { handle, range: { ...range, start: next } };
    }
    return {
      handle: "end",
      range: { end: next, start: range.end },
    };
  }

  if (compareTerminalBufferCells(next, range.start, cols) >= 0) {
    return { handle, range: { ...range, end: next } };
  }
  return {
    handle: "start",
    range: { end: range.start, start: next },
  };
}

export function terminalTouchSelectionRect({
  range,
  screenRect,
  terminal,
}: TerminalTouchSelectionRectArgs): TerminalTouchSelectionRect | null {
  const startRow = range.start.row - terminal.buffer.active.viewportY;
  const endRow = range.end.row - terminal.buffer.active.viewportY;
  if (
    terminal.cols <= 0 ||
    terminal.rows <= 0 ||
    screenRect.width <= 0 ||
    screenRect.height <= 0 ||
    startRow < 0 ||
    endRow >= terminal.rows
  ) {
    return null;
  }

  const cellWidth = screenRect.width / terminal.cols;
  const cellHeight = screenRect.height / terminal.rows;
  const singleRow = range.start.row === range.end.row;
  const left = singleRow
    ? screenRect.left + range.start.column * cellWidth
    : screenRect.left;
  const right = singleRow
    ? screenRect.left + (range.end.column + 1) * cellWidth
    : screenRect.left + screenRect.width;
  const top = screenRect.top + startRow * cellHeight - 24;
  const bottom = screenRect.top + (endRow + 1) * cellHeight + 24;

  return {
    bottom,
    height: bottom - top,
    left,
    right,
    top,
    width: right - left,
  };
}

export function terminalTouchSelectionAnchorFromPoint(
  point: TerminalSelectionAnchorPoint,
): TerminalSelectionAnchor {
  if (point.y >= TERMINAL_TOUCH_SELECTION_MENU_MIN_TOP_SPACE_PX) {
    return {
      point: {
        x: point.x,
        y: point.y - TERMINAL_TOUCH_SELECTION_MENU_CLEARANCE_PX,
      },
      side: "top",
    };
  }
  return {
    point: {
      x: point.x,
      y: point.y + TERMINAL_TOUCH_SELECTION_MENU_CLEARANCE_PX,
    },
    side: "bottom",
  };
}

export function resolveTerminalTouchTapAction({
  hasSelection,
  isKeyboardVisible,
  isUrl,
}: ResolveTerminalTouchTapActionArgs): TerminalTouchTapAction {
  if (isUrl) {
    return "open-url";
  }
  if (hasSelection) {
    return "dismiss-selection";
  }
  return isKeyboardVisible ? "show-paste" : "focus";
}

export function isTerminalSoftwareKeyboardVisible({
  layoutViewportHeight,
  visualViewportHeight,
  visualViewportOffsetTop,
}: TerminalSoftwareKeyboardVisibilityArgs): boolean {
  return (
    layoutViewportHeight - visualViewportHeight - visualViewportOffsetTop >=
    TERMINAL_SOFTWARE_KEYBOARD_MIN_HEIGHT_PX
  );
}

export function findTerminalUrlAtCell(
  buffer: IBuffer,
  cols: number,
  position: TerminalBufferCellPosition,
): string | null {
  let firstRow = position.row;
  while (firstRow > 0 && buffer.getLine(firstRow)?.isWrapped) {
    firstRow -= 1;
  }

  let lastRow = position.row;
  while (
    lastRow + 1 < buffer.length &&
    buffer.getLine(lastRow + 1)?.isWrapped
  ) {
    lastRow += 1;
  }

  let text = "";
  let targetOffset: number | null = null;
  for (let row = firstRow; row <= lastRow; row += 1) {
    const line = buffer.getLine(row);
    if (!line) {
      continue;
    }
    for (let column = 0; column < Math.min(cols, line.length); column += 1) {
      const cell = line.getCell(column);
      if (!cell || cell.getWidth() === 0) {
        continue;
      }
      if (row === position.row && column === position.column) {
        targetOffset = text.length;
      }
      text += cell.getChars() || " ";
    }
  }

  if (targetOffset === null) {
    return null;
  }

  const urlPattern =
    /(https?):[/]{2}[^\s"'!*(){}|\\^<>`]*[^\s"':,.!?{}|\\^~\[\]`()<>]/gi;
  for (const match of text.matchAll(urlPattern)) {
    const start = match.index;
    const url = match[0];
    if (targetOffset >= start && targetOffset < start + url.length) {
      return url;
    }
  }
  return null;
}

function terminalBufferCellFromPointer(
  terminal: XTermTerminal,
  event: Pick<MouseEvent, "clientX" | "clientY">,
  clampToScreen = false,
): TerminalBufferCellPosition | null {
  const screen = terminal.element?.querySelector<HTMLElement>(".xterm-screen");
  if (!screen) {
    return null;
  }
  const screenRect = screen.getBoundingClientRect();
  return terminalBufferCellFromScreenPoint({
    clientX: clampToScreen
      ? Math.min(screenRect.right, Math.max(screenRect.left, event.clientX))
      : event.clientX,
    clientY: clampToScreen
      ? Math.min(screenRect.bottom, Math.max(screenRect.top, event.clientY))
      : event.clientY,
    cols: terminal.cols,
    rows: terminal.rows,
    screenRect,
    viewportY: terminal.buffer.active.viewportY,
  });
}

function terminalCursorScreenPointFromTerminal(
  terminal: XTermTerminal,
): TerminalSelectionAnchorPoint | null {
  const screen = terminal.element?.querySelector<HTMLElement>(".xterm-screen");
  if (!screen) {
    return null;
  }

  const buffer = terminal.buffer.active;
  return terminalCursorScreenPoint({
    baseY: buffer.baseY,
    cols: terminal.cols,
    cursorX: buffer.cursorX,
    cursorY: buffer.cursorY,
    rows: terminal.rows,
    screenRect: screen.getBoundingClientRect(),
    viewportY: buffer.viewportY,
  });
}

function pointerMovedPastTapThreshold(
  start: TerminalSelectionAnchorPoint | null,
  end: TerminalSelectionAnchorPoint | null,
): boolean {
  if (!start || !end) {
    return true;
  }
  return (
    Math.hypot(end.x - start.x, end.y - start.y) >
    TERMINAL_TOUCH_TAP_MOVEMENT_THRESHOLD_PX
  );
}

function buildTerminalSelection({
  anchor,
  containerElement,
  rect,
  text,
}: {
  anchor: TerminalSelectionAnchor | null;
  containerElement: HTMLElement;
  rect?: DOMRect;
  text: string;
}): MessageProseSelection | null {
  const trimmedText = text.trim();
  if (trimmedText.length === 0) {
    return null;
  }

  const selection: MessageProseSelection = {
    text: trimmedText,
    rect:
      rect ??
      (anchor === null
        ? containerElement.getBoundingClientRect()
        : new DOMRect(anchor.point.x, anchor.point.y, 0, 0)),
  };
  if (anchor !== null && rect === undefined) {
    selection.anchorPoint = anchor.point;
    selection.anchorSide = anchor.side;
  }
  return selection;
}

function TerminalPasteMenu({
  anchor,
  onDismiss,
  onPaste,
}: {
  anchor: TerminalSelectionAnchor | null;
  onDismiss: () => void;
  onPaste: () => void;
}) {
  const portalScopeProps = usePortalScopeProps();
  const ignoreNextClickRef = useRef(false);
  const anchorLeft = anchor?.point.x ?? 0;
  const anchorTop = anchor?.point.y ?? 0;
  const virtualAnchor = useMemo(
    () => ({
      getBoundingClientRect: () => new DOMRect(anchorLeft, anchorTop, 0, 0),
    }),
    [anchorLeft, anchorTop],
  );
  const virtualAnchorRef = useMemo(
    () => ({ current: virtualAnchor }),
    [virtualAnchor],
  );

  useEffect(() => {
    if (!anchor) {
      return;
    }
    const dismiss = () => onDismiss();
    window.addEventListener("resize", dismiss);
    return () => window.removeEventListener("resize", dismiss);
  }, [anchor, onDismiss]);

  if (!anchor) {
    return null;
  }

  const activate = () => {
    onDismiss();
    onPaste();
  };

  return (
    <PopoverPrimitive.Root
      open
      onOpenChange={(open) => {
        if (!open) {
          onDismiss();
        }
      }}
    >
      <PopoverPrimitive.Anchor virtualRef={virtualAnchorRef} />
      <PopoverPrimitive.Portal>
        <PopoverPrimitive.Content
          {...portalScopeProps}
          side={anchor.side}
          align="center"
          sideOffset={6}
          collisionPadding={8}
          className="z-50 rounded-md border bg-popover p-0.5 text-popover-foreground shadow-md outline-none data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95"
          onPointerDown={(event) => event.stopPropagation()}
          onPointerUp={(event) => event.stopPropagation()}
          onEscapeKeyDown={onDismiss}
          onOpenAutoFocus={(event) => event.preventDefault()}
          onCloseAutoFocus={(event) => event.preventDefault()}
        >
          <button
            type="button"
            className="inline-flex min-h-8 cursor-pointer select-none items-center rounded px-3 text-xs text-foreground transition-colors hover:bg-surface-recessed focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            onPointerDown={(event) => {
              event.preventDefault();
              event.stopPropagation();
              if (event.pointerType !== "mouse") {
                ignoreNextClickRef.current = true;
              }
            }}
            onPointerUp={(event) => {
              event.stopPropagation();
              if (event.pointerType !== "mouse" && ignoreNextClickRef.current) {
                activate();
              }
            }}
            onPointerCancel={() => {
              ignoreNextClickRef.current = false;
            }}
            onClick={() => {
              if (ignoreNextClickRef.current) {
                ignoreNextClickRef.current = false;
                return;
              }
              activate();
            }}
          >
            Paste
          </button>
        </PopoverPrimitive.Content>
      </PopoverPrimitive.Portal>
    </PopoverPrimitive.Root>
  );
}

function writeTerminalStatus({
  terminal,
  text,
}: WriteTerminalStatusArgs): void {
  terminal.write(`\r\n\x1b[2m${text}\x1b[0m\r\n`);
}

function writeTerminalSessionStatusNotice({
  lastNotice,
  session,
  terminal,
}: WriteTerminalSessionStatusNoticeArgs): void {
  switch (session.status) {
    case "disconnected":
      if (lastNotice.current === "disconnected") {
        return;
      }
      lastNotice.current = "disconnected";
      writeTerminalStatus({ terminal, text: "Terminal disconnected" });
      return;
    case "exited":
      if (lastNotice.current === "exited") {
        return;
      }
      lastNotice.current = "exited";
      writeTerminalStatus({
        terminal,
        text:
          session.exitCode === null
            ? "Terminal exited"
            : `Terminal exited with code ${session.exitCode}`,
      });
      return;
    case "starting":
    case "running":
      lastNotice.current = null;
      return;
  }
}

function openTerminalWebLink({
  event,
  onOpenLink,
  uri,
}: OpenTerminalWebLinkArgs): void {
  if (onOpenLink({ href: uri })) {
    event.preventDefault();
    return;
  }
  openUrlInExternalBrowser(uri);
}

export function writeTerminalOutput({
  data,
  isReplay,
  replayWriteState,
  terminal,
}: TerminalOutputWriteArgs): void {
  if (!isReplay) {
    terminal.write(data);
    return;
  }

  replayWriteState.suppressedWriteCount += 1;
  terminal.write(data, () => {
    replayWriteState.suppressedWriteCount -= 1;
  });
}

function handleTerminalServerMessage({
  message,
  onSessionChange,
  replayNextSeq,
  replayWriteState,
  setReplayNextSeq,
  terminal,
}: HandleTerminalServerMessageArgs): void {
  switch (message.type) {
    case "attached":
      onSessionChange?.(message.session);
      setReplayNextSeq(message.nextSeq);
      return;
    case "pong":
      return;
    case "session-updated":
      onSessionChange?.(message.session);
      return;
    case "output":
      writeTerminalOutput({
        data: decodeTerminalOutputBytes(message.chunk.dataBase64),
        isReplay: replayNextSeq !== null && message.chunk.seq < replayNextSeq,
        replayWriteState,
        terminal,
      });
      return;
    case "error":
      writeTerminalStatus({
        terminal,
        text: `Terminal error: ${message.message}`,
      });
      return;
    case "exited":
      onSessionChange?.(message.session);
      writeTerminalStatus({
        terminal,
        text:
          message.session.exitCode === null
            ? "Terminal exited"
            : `Terminal exited with code ${message.session.exitCode}`,
      });
      return;
  }
}

export function ThreadTerminalView({
  autoFocus,
  isPanelOpen,
  onAutoFocusHandled,
  onOpenLink,
  onSelectionAddToChat,
  onSessionChange,
  onTitleChange,
  onUserInput,
  session,
}: ThreadTerminalViewProps) {
  const [activeSelection, setActiveSelection] =
    useState<MessageProseSelection | null>(null);
  const [touchSelectionHandles, setTouchSelectionHandles] =
    useState<TerminalSelectionHandles | null>(null);
  const [pasteAnchor, setPasteAnchor] =
    useState<TerminalSelectionAnchor | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const terminalRef = useRef<XTermTerminal | null>(null);
  const pointerIsDownRef = useRef(false);
  const pointerStartPointRef = useRef<TerminalSelectionAnchorPoint | null>(
    null,
  );
  const activeTouchPointerIdRef = useRef<number | null>(null);
  const touchHandledByPointerEventsRef = useRef(false);
  const touchFocusGestureRef = useRef<TerminalTouchFocusGesture | null>(null);
  const lastPointerReleaseAnchorRef = useRef<TerminalSelectionAnchor | null>(
    null,
  );
  const touchLongPressTimerRef = useRef<number | null>(null);
  const touchLongPressActivatedRef = useRef(false);
  const touchSelectionRangeRef = useRef<TerminalBufferCellRange | null>(null);
  const touchSelectionHandleDragRef =
    useRef<TerminalSelectionHandleDrag | null>(null);
  const onSessionChangeRef = useRef<
    ((session: TerminalSession) => void) | undefined
  >(onSessionChange);
  const onTitleChangeRef = useRef<TerminalTitleChangeHandler | undefined>(
    onTitleChange,
  );
  const onUserInputRef = useRef<(() => void) | undefined>(onUserInput);
  const onAutoFocusHandledRef = useRef<(() => void) | undefined>(
    onAutoFocusHandled,
  );
  const autoFocusRef = useRef(autoFocus);
  const isPanelOpenRef = useRef(isPanelOpen);
  const sessionStatusRef = useRef<TerminalSession["status"]>(session.status);
  const sessionRef = useRef(session);
  const lastStatusNoticeRef = useRef<TerminalSessionStatusNotice | null>(null);
  const scheduleFitRef = useRef<TerminalFitScheduler | null>(null);
  const preferredTheme = usePreferredTheme();
  // The xterm canvas bakes its palette, so re-apply the theme on app-palette
  // changes too, not just light/dark toggles.
  const appThemeEpoch = useAppThemeEpoch();
  const appNavigation = useAppNavigationHost();
  const handleOpenLinkByPreference = useCallback<MarkdownPreviewLinkHandler>(
    ({ href }) => appNavigation.openUrl({ url: href }),
    [appNavigation],
  );
  const effectiveOnOpenLink = onOpenLink ?? handleOpenLinkByPreference;
  const onOpenLinkRef = useRef<MarkdownPreviewLinkHandler>(effectiveOnOpenLink);

  autoFocusRef.current = autoFocus;
  isPanelOpenRef.current = isPanelOpen;
  sessionStatusRef.current = session.status;
  sessionRef.current = session;
  onAutoFocusHandledRef.current = onAutoFocusHandled;
  onOpenLinkRef.current = effectiveOnOpenLink;
  onSessionChangeRef.current = onSessionChange;
  onTitleChangeRef.current = onTitleChange;
  onUserInputRef.current = onUserInput;

  const reportTerminalSelection = useCallback(
    (anchor: TerminalSelectionAnchor | null) => {
      const terminal = terminalRef.current;
      const container = containerRef.current;
      if (!terminal || !container) {
        setActiveSelection(null);
        return;
      }
      const screen =
        terminal.element?.querySelector<HTMLElement>(".xterm-screen");
      const range = touchSelectionRangeRef.current;
      const selectionRect =
        screen && range
          ? terminalTouchSelectionRect({
              range,
              screenRect: screen.getBoundingClientRect(),
              terminal,
            })
          : null;
      const rect = selectionRect
        ? new DOMRect(
            selectionRect.left,
            selectionRect.top,
            selectionRect.width,
            selectionRect.height,
          )
        : undefined;
      setActiveSelection(
        buildTerminalSelection({
          anchor,
          containerElement: container,
          rect,
          text: terminal.getSelection(),
        }),
      );
      setPasteAnchor(null);
    },
    [],
  );

  const syncTouchSelectionHandles = useCallback(() => {
    const terminal = terminalRef.current;
    const container = containerRef.current;
    const range = touchSelectionRangeRef.current;
    const screen =
      terminal?.element?.querySelector<HTMLElement>(".xterm-screen");
    if (!terminal || !container || !range || !screen) {
      setTouchSelectionHandles(null);
      return;
    }

    const containerRect = container.parentElement?.getBoundingClientRect();
    if (!containerRect) {
      setTouchSelectionHandles(null);
      return;
    }
    const screenRect = screen.getBoundingClientRect();
    const start = terminalSelectionHandlePoint({
      containerRect,
      edge: "start",
      position: range.start,
      screenRect,
      terminal,
    });
    const end = terminalSelectionHandlePoint({
      containerRect,
      edge: "end",
      position: range.end,
      screenRect,
      terminal,
    });
    setTouchSelectionHandles(start && end ? { end, start } : null);
  }, []);

  const cancelTouchLongPress = useCallback(() => {
    if (touchLongPressTimerRef.current !== null) {
      window.clearTimeout(touchLongPressTimerRef.current);
      touchLongPressTimerRef.current = null;
    }
  }, []);

  const clearTerminalSelection = useCallback(() => {
    cancelTouchLongPress();
    terminalRef.current?.clearSelection();
    touchSelectionRangeRef.current = null;
    touchSelectionHandleDragRef.current = null;
    touchLongPressActivatedRef.current = false;
    setTouchSelectionHandles(null);
    setActiveSelection(null);
    setPasteAnchor(null);
  }, [cancelTouchLongPress]);

  const dismissTerminalPasteMenu = useCallback(() => {
    setPasteAnchor(null);
  }, []);

  const handleSelectionAddToChat = useCallback(
    (text: string) => {
      onSelectionAddToChat?.(text);
      clearTerminalSelection();
    },
    [clearTerminalSelection, onSelectionAddToChat],
  );

  const handleSelectionCopy = useCallback(
    (text: string) => {
      void copyToClipboardWithToast(text, {
        successMessage: "Copied terminal text",
      });
      clearTerminalSelection();
    },
    [clearTerminalSelection],
  );

  const focusTerminalForTouchInput = useCallback((reopenKeyboard = false) => {
    const terminal = terminalRef.current;
    if (!terminal) {
      return;
    }
    terminal.scrollToBottom();
    if (reopenKeyboard && terminal.textarea === document.activeElement) {
      terminal.blur();
    }
    terminal.focus();
    scheduleFitRef.current?.();
  }, []);

  const handleTerminalPaste = useCallback(async () => {
    const terminal = terminalRef.current;
    if (!terminal || sessionStatusRef.current !== "running") {
      return;
    }
    focusTerminalForTouchInput();
    if (!navigator.clipboard?.readText) {
      appToast.error("Clipboard access is unavailable");
      return;
    }
    try {
      const text = await navigator.clipboard.readText();
      if (text.length === 0) {
        return;
      }
      terminal.paste(text);
      terminal.scrollToBottom();
    } catch {
      appToast.error("Couldn’t read the clipboard");
    }
  }, [focusTerminalForTouchInput]);

  const handleTerminalPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (
        event.pointerType === "touch" &&
        !shouldStartTerminalTouchPointerGesture(
          activeTouchPointerIdRef.current,
          event.isPrimary,
        )
      ) {
        return;
      }
      if (event.pointerType === "touch") {
        activeTouchPointerIdRef.current = event.pointerId;
        touchHandledByPointerEventsRef.current = true;
      }
      pointerIsDownRef.current = true;
      pointerStartPointRef.current =
        terminalSelectionAnchorPointFromEvent(event);
      touchLongPressActivatedRef.current = false;
      if (event.pointerType !== "touch") {
        return;
      }

      cancelTouchLongPress();
      setPasteAnchor(null);
      const target = event.currentTarget;
      const pointerId = event.pointerId;
      const point = terminalSelectionAnchorPointFromEvent(event);
      touchLongPressTimerRef.current = window.setTimeout(() => {
        touchLongPressTimerRef.current = null;
        const terminal = terminalRef.current;
        const cell = terminal
          ? terminalBufferCellFromPointer(terminal, event)
          : null;
        const range =
          terminal && cell
            ? terminalWordRangeAtCell(
                terminal.buffer.active,
                terminal.cols,
                cell,
              )
            : null;
        if (!terminal || !range || !point) {
          return;
        }

        touchLongPressActivatedRef.current = true;
        touchFocusGestureRef.current = null;
        touchSelectionRangeRef.current = range;
        target.setPointerCapture(pointerId);
        const selection = terminalSelectionRangeFromCells(
          range.start,
          range.end,
          terminal.cols,
        );
        terminal.select(selection.column, selection.row, selection.length);
        syncTouchSelectionHandles();
        reportTerminalSelection(terminalTouchSelectionAnchorFromPoint(point));
      }, TERMINAL_TOUCH_LONG_PRESS_DELAY_MS);
    },
    [cancelTouchLongPress, reportTerminalSelection, syncTouchSelectionHandles],
  );

  const handleTerminalPointerMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (
        event.pointerType === "touch" &&
        activeTouchPointerIdRef.current !== event.pointerId
      ) {
        return;
      }
      if (
        event.pointerType === "touch" &&
        pointerMovedPastTapThreshold(
          pointerStartPointRef.current,
          terminalSelectionAnchorPointFromEvent(event),
        )
      ) {
        cancelTouchLongPress();
      }
    },
    [cancelTouchLongPress],
  );

  const handleTerminalPointerRelease = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (
        event.pointerType === "touch" &&
        activeTouchPointerIdRef.current !== event.pointerId
      ) {
        return;
      }
      if (event.pointerType === "touch") {
        activeTouchPointerIdRef.current = null;
      }
      const pointerStartPoint = pointerStartPointRef.current;
      const anchor = terminalSelectionAnchorFromPointerRelease(
        pointerStartPoint,
        event,
      );
      lastPointerReleaseAnchorRef.current = anchor;
      pointerIsDownRef.current = false;
      pointerStartPointRef.current = null;
      cancelTouchLongPress();
      if (touchLongPressActivatedRef.current) {
        touchLongPressActivatedRef.current = false;
        event.preventDefault();
        if (event.currentTarget.hasPointerCapture(event.pointerId)) {
          event.currentTarget.releasePointerCapture(event.pointerId);
        }
      } else if (event.pointerType === "touch") {
        if (
          pointerMovedPastTapThreshold(
            pointerStartPoint,
            terminalSelectionAnchorPointFromEvent(event),
          )
        ) {
          syncTouchSelectionHandles();
          return;
        }
        const terminal = terminalRef.current;
        const cell = terminal
          ? terminalBufferCellFromPointer(terminal, event)
          : null;
        const uri =
          terminal && cell
            ? findTerminalUrlAtCell(terminal.buffer.active, terminal.cols, cell)
            : null;
        const action = resolveTerminalTouchTapAction({
          hasSelection: Boolean(
            terminal?.hasSelection() || touchSelectionRangeRef.current,
          ),
          isKeyboardVisible: window.visualViewport
            ? isTerminalSoftwareKeyboardVisible({
                layoutViewportHeight: window.innerHeight,
                visualViewportHeight: window.visualViewport.height,
                visualViewportOffsetTop: window.visualViewport.offsetTop,
              })
            : false,
          isUrl: uri !== null,
        });
        switch (action) {
          case "open-url":
            event.preventDefault();
            if (uri && !onOpenLinkRef.current({ href: uri })) {
              openUrlInExternalBrowser(uri);
            }
            clearTerminalSelection();
            return;
          case "dismiss-selection":
            clearTerminalSelection();
            return;
          case "focus":
            focusTerminalForTouchInput(true);
            return;
          case "show-paste": {
            const point =
              (terminal
                ? terminalCursorScreenPointFromTerminal(terminal)
                : null) ?? terminalSelectionAnchorPointFromEvent(event);
            if (point) {
              setPasteAnchor({ point, side: "top" });
            }
            return;
          }
        }
      }
      window.requestAnimationFrame(() => {
        reportTerminalSelection(anchor);
        syncTouchSelectionHandles();
      });
    },
    [
      cancelTouchLongPress,
      clearTerminalSelection,
      focusTerminalForTouchInput,
      reportTerminalSelection,
      syncTouchSelectionHandles,
    ],
  );

  const handleTerminalPointerCancel = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (
        event.pointerType === "touch" &&
        activeTouchPointerIdRef.current !== event.pointerId
      ) {
        return;
      }
      if (event.pointerType === "touch") {
        activeTouchPointerIdRef.current = null;
      }
      cancelTouchLongPress();
      pointerIsDownRef.current = false;
      pointerStartPointRef.current = null;
      touchLongPressActivatedRef.current = false;
      window.requestAnimationFrame(() => {
        reportTerminalSelection(lastPointerReleaseAnchorRef.current);
        syncTouchSelectionHandles();
      });
    },
    [cancelTouchLongPress, reportTerminalSelection, syncTouchSelectionHandles],
  );

  const handleSelectionHandlePointerDown = useCallback(
    (
      handle: TerminalSelectionHandle,
      event: ReactPointerEvent<HTMLButtonElement>,
    ) => {
      event.preventDefault();
      event.stopPropagation();
      pointerIsDownRef.current = true;
      touchSelectionHandleDragRef.current = {
        handle,
        pointerId: event.pointerId,
      };
      setActiveSelection(null);
      event.currentTarget.setPointerCapture(event.pointerId);
    },
    [],
  );

  const handleSelectionHandlePointerMove = useCallback(
    (event: ReactPointerEvent<HTMLButtonElement>) => {
      const drag = touchSelectionHandleDragRef.current;
      const terminal = terminalRef.current;
      const range = touchSelectionRangeRef.current;
      if (!drag || !terminal || !range || drag.pointerId !== event.pointerId) {
        return;
      }

      event.preventDefault();
      event.stopPropagation();
      const next = terminalBufferCellFromPointer(terminal, event, true);
      if (!next) {
        return;
      }
      const moved = moveTerminalSelectionHandle(
        drag.handle,
        range,
        next,
        terminal.cols,
      );
      drag.handle = moved.handle;
      const updatedRange = moved.range;

      touchSelectionRangeRef.current = updatedRange;
      const selection = terminalSelectionRangeFromCells(
        updatedRange.start,
        updatedRange.end,
        terminal.cols,
      );
      terminal.select(selection.column, selection.row, selection.length);
      syncTouchSelectionHandles();
    },
    [syncTouchSelectionHandles],
  );

  const handleSelectionHandlePointerRelease = useCallback(
    (event: ReactPointerEvent<HTMLButtonElement>) => {
      const drag = touchSelectionHandleDragRef.current;
      if (!drag || drag.pointerId !== event.pointerId) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
      touchSelectionHandleDragRef.current = null;
      pointerIsDownRef.current = false;
      lastPointerReleaseAnchorRef.current =
        terminalTouchSelectionAnchorFromPoint({
          x: event.clientX,
          y: event.clientY,
        });
      reportTerminalSelection(lastPointerReleaseAnchorRef.current);
      syncTouchSelectionHandles();
    },
    [reportTerminalSelection, syncTouchSelectionHandles],
  );

  const handleTerminalTouchStart = useCallback(
    (event: ReactTouchEvent<HTMLDivElement>) => {
      const touches = terminalTouchPoints(event.touches);
      touchFocusGestureRef.current = startTerminalTouchFocusGesture(
        touches,
        event.timeStamp,
      );
      if (touches.length !== 1) {
        cancelTouchLongPress();
        activeTouchPointerIdRef.current = null;
        pointerIsDownRef.current = false;
        pointerStartPointRef.current = null;
        touchLongPressActivatedRef.current = false;
      }
    },
    [cancelTouchLongPress],
  );

  const handleTerminalTouchMove = useCallback(
    (event: ReactTouchEvent<HTMLDivElement>) => {
      touchFocusGestureRef.current = updateTerminalTouchFocusGesture(
        touchFocusGestureRef.current,
        terminalTouchPoints(event.touches),
      );
    },
    [],
  );

  const handleTerminalTouchEnd = useCallback(
    (event: ReactTouchEvent<HTMLDivElement>) => {
      const gesture = touchFocusGestureRef.current;
      touchFocusGestureRef.current = null;
      const handledByPointerEvents = touchHandledByPointerEventsRef.current;
      if (event.touches.length === 0) {
        touchHandledByPointerEventsRef.current = false;
      }
      // Keep the upstream touch fallback for browsers where a pointer gesture
      // never reached this component. A handled pointer owns the tap action.
      focusTerminalFromTouchRelease({
        changedTouches: terminalTouchPoints(event.changedTouches),
        focus: () => terminalRef.current?.focus(),
        gesture,
        handledByPointerEvents,
        releasedAt: event.timeStamp,
        remainingTouchCount: event.touches.length,
      });
    },
    [],
  );

  const handleTerminalTouchCancel = useCallback(() => {
    cancelTouchLongPress();
    activeTouchPointerIdRef.current = null;
    pointerIsDownRef.current = false;
    pointerStartPointRef.current = null;
    touchHandledByPointerEventsRef.current = false;
    touchFocusGestureRef.current = null;
    touchLongPressActivatedRef.current = false;
  }, [cancelTouchLongPress]);

  useEffect(() => {
    cancelTouchLongPress();
    touchSelectionRangeRef.current = null;
    setTouchSelectionHandles(null);
    activeTouchPointerIdRef.current = null;
    touchHandledByPointerEventsRef.current = false;
    touchFocusGestureRef.current = null;
    setActiveSelection(null);
    setPasteAnchor(null);
  }, [cancelTouchLongPress, session.id]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) {
      return;
    }

    const activeElementAtMount = document.activeElement;

    let disposed = false;
    let transport: TerminalWebSocketTransport | null = null;
    let terminal: XTermTerminal | null = null;
    let fitAddon: FitAddon | null = null;
    let replayNextSeq: number | null = null;
    const replayWriteState: TerminalReplayWriteState = {
      suppressedWriteCount: 0,
    };
    let resizeAnimationFrame: number | null = null;
    let selectionAnimationFrame: number | null = null;
    let resizeObserver: ResizeObserver | null = null;
    let selectionChangeDisposable: { dispose: () => void } | null = null;
    let scrollDisposable: { dispose: () => void } | null = null;
    let removeTerminalFocusListener: (() => void) | null = null;
    let removeVisualViewportListener: (() => void) | null = null;

    async function mountTerminal(
      containerElement: HTMLDivElement,
    ): Promise<void> {
      const requiredModulesPromise = Promise.all([
        import("@xterm/xterm"),
        import("@xterm/addon-fit"),
        import("@xterm/addon-web-links"),
        import("@xterm/addon-unicode11"),
      ]);
      const webglAddonModulePromise = loadOptionalTerminalWebglAddon(
        () => import("@xterm/addon-webgl"),
      );
      const [
        { Terminal },
        { FitAddon: LoadedFitAddon },
        { WebLinksAddon },
        { Unicode11Addon },
      ] = await requiredModulesPromise;
      const webglAddonModule = await webglAddonModulePromise;
      if (disposed) {
        return;
      }

      terminal = new Terminal({
        allowProposedApi: TERMINAL_ALLOW_PROPOSED_API,
        convertEol: true,
        cursorBlink: true,
        fontFamily: TERMINAL_FONT_FAMILY,
        fontSize: 12,
        scrollback: 10_000,
        theme: buildTerminalTheme(),
      });
      terminalRef.current = terminal;
      fitAddon = new LoadedFitAddon();
      terminal.loadAddon(fitAddon);
      terminal.loadAddon(new Unicode11Addon());
      terminal.unicode.activeVersion = TERMINAL_UNICODE_VERSION;
      terminal.loadAddon(
        new WebLinksAddon((event, uri) => {
          openTerminalWebLink({
            event,
            onOpenLink: onOpenLinkRef.current,
            uri,
          });
        }),
      );
      // The DOM renderer measures every newly encountered glyph with
      // synchronous layout reads. Register WebGL before opening xterm so the
      // DOM renderer is never created when WebGL is available.
      if (webglAddonModule !== null) {
        loadTerminalWebglRenderer(
          terminal,
          () => new webglAddonModule.WebglAddon(),
        );
      }
      terminal.open(containerElement);
      writeTerminalSessionStatusNotice({
        lastNotice: lastStatusNoticeRef,
        session: sessionRef.current,
        terminal,
      });
      const fitTerminal = () => {
        if (!fitAddon || !terminal) {
          return;
        }
        if (!hasVisibleTerminalSize({ containerElement })) {
          return;
        }
        fitAddon.fit();
        transport?.sendResize(terminal.cols, terminal.rows);
        if (document.activeElement === terminal.textarea) {
          terminal.scrollToBottom();
        }
        syncTouchSelectionHandles();
      };
      const scheduleFit: TerminalFitScheduler = () => {
        if (resizeAnimationFrame !== null) {
          return;
        }
        resizeAnimationFrame = window.requestAnimationFrame(() => {
          resizeAnimationFrame = null;
          fitTerminal();
        });
      };
      fitTerminal();
      scheduleFitRef.current = scheduleFit;
      const currentActiveElement = document.activeElement;
      // A terminal can mount after either an explicit terminal action or a
      // passive panel swap during navigation. Only the explicit action may
      // replace an existing focus owner, and neither path may override focus
      // that moved elsewhere while xterm's modules were loading.
      if (
        shouldFocusTerminalAfterAsyncMount({
          currentFocusIsAvailable:
            currentActiveElement !== null &&
            currentActiveElement !== document.body &&
            currentActiveElement.isConnected,
          hasExplicitFocusRequest: autoFocusRef.current,
          focusMovedDuringMount: currentActiveElement !== activeElementAtMount,
          isPanelOpen: isPanelOpenRef.current,
        })
      ) {
        terminal.focus();
        onAutoFocusHandledRef.current?.();
      }

      const activeTerminal = terminal;
      let hasOpened = false;
      let reconnectNoticeVisible = false;
      const activeTransport = new TerminalWebSocketTransport({
        onConnectionState: (state) => {
          if (disposed) {
            return;
          }
          if (state === "reconnecting" && !reconnectNoticeVisible) {
            reconnectNoticeVisible = true;
            writeTerminalStatus({
              terminal: activeTerminal,
              text: "Terminal connection lost; reconnecting...",
            });
            return;
          }
          if (state === "open") {
            if (hasOpened && reconnectNoticeVisible) {
              writeTerminalStatus({
                terminal: activeTerminal,
                text: "Terminal reconnected",
              });
            }
            hasOpened = true;
            reconnectNoticeVisible = false;
          }
        },
        onInputOverflow: (maxBytes) => {
          writeTerminalStatus({
            terminal: activeTerminal,
            text: `Terminal input queue is full (${maxBytes} bytes); input was not sent`,
          });
        },
        onInvalidMessage: () => {
          writeTerminalStatus({
            terminal: activeTerminal,
            text: "Terminal received an invalid server message",
          });
        },
        onMessage: (message) => {
          handleTerminalServerMessage({
            message,
            onSessionChange: onSessionChangeRef.current,
            replayNextSeq,
            replayWriteState,
            setReplayNextSeq: (nextSeq) => {
              replayNextSeq = nextSeq;
            },
            terminal: activeTerminal,
          });
        },
        onSequenceGap: () => {
          activeTerminal.reset();
          writeTerminalStatus({
            terminal: activeTerminal,
            text: "Some terminal output was unavailable after reconnect",
          });
        },
        shouldReconnect: () =>
          !disposed && sessionStatusRef.current === "running",
        url: buildTerminalWebSocketUrl({ terminalId: session.id }),
      });
      transport = activeTransport;
      activeTransport.sendResize(activeTerminal.cols, activeTerminal.rows);
      activeTransport.start();
      const sendTerminalInput = (dataBase64: string) =>
        activeTransport.sendInput(dataBase64);
      activeTerminal.onData((data) => {
        setPasteAnchor(null);
        forwardTerminalData({
          data,
          onInput: sendTerminalInput,
          onUserInput: onUserInputRef.current,
          replayWriteState,
          sessionStatus: sessionStatusRef.current,
        });
      });
      activeTerminal.onTitleChange((title) => {
        if (replayWriteState.suppressedWriteCount > 0) {
          return;
        }
        if (sessionStatusRef.current !== "running") {
          return;
        }
        onTitleChangeRef.current?.(title);
      });
      const scheduleSelectionReport = () => {
        if (pointerIsDownRef.current || selectionAnimationFrame !== null) {
          return;
        }
        selectionAnimationFrame = window.requestAnimationFrame(() => {
          selectionAnimationFrame = null;
          reportTerminalSelection(lastPointerReleaseAnchorRef.current);
        });
      };
      selectionChangeDisposable = activeTerminal.onSelectionChange(
        scheduleSelectionReport,
      );
      const terminalTextarea = activeTerminal.textarea;
      if (terminalTextarea) {
        const handleTerminalFocus = () => scheduleFit();
        terminalTextarea.addEventListener("focus", handleTerminalFocus);
        removeTerminalFocusListener = () => {
          terminalTextarea.removeEventListener("focus", handleTerminalFocus);
        };
      }
      scrollDisposable = activeTerminal.onScroll(() => {
        syncTouchSelectionHandles();
      });
      const visualViewport = window.visualViewport;
      if (visualViewport) {
        const handleVisualViewportChange = () => {
          if (document.activeElement === activeTerminal.textarea) {
            scheduleFit();
          }
        };
        visualViewport.addEventListener("resize", handleVisualViewportChange);
        visualViewport.addEventListener("scroll", handleVisualViewportChange);
        removeVisualViewportListener = () => {
          visualViewport.removeEventListener(
            "resize",
            handleVisualViewportChange,
          );
          visualViewport.removeEventListener(
            "scroll",
            handleVisualViewportChange,
          );
        };
      }

      resizeObserver = new ResizeObserver((entries) => {
        if (!hasVisibleTerminalSize({ containerElement, entries })) {
          return;
        }
        scheduleFit();
      });
      resizeObserver.observe(containerElement);
    }

    void mountTerminal(container).catch((error) => {
      if (!disposed) {
        container.textContent =
          error instanceof Error ? error.message : String(error);
      }
    });

    return () => {
      disposed = true;
      if (resizeAnimationFrame !== null) {
        window.cancelAnimationFrame(resizeAnimationFrame);
      }
      if (selectionAnimationFrame !== null) {
        window.cancelAnimationFrame(selectionAnimationFrame);
      }
      resizeObserver?.disconnect();
      selectionChangeDisposable?.dispose();
      scrollDisposable?.dispose();
      removeTerminalFocusListener?.();
      removeVisualViewportListener?.();
      transport?.dispose();
      terminal?.dispose();
      terminalRef.current = null;
      scheduleFitRef.current = null;
    };
  }, [
    reportTerminalSelection,
    session.id,
    session.threadId,
    syncTouchSelectionHandles,
  ]);

  useEffect(
    () => () => {
      cancelTouchLongPress();
    },
    [cancelTouchLongPress],
  );

  useEffect(() => {
    if (!isPanelOpen || !autoFocus) {
      return;
    }
    const terminal = terminalRef.current;
    if (terminal !== null) {
      terminal.focus();
      onAutoFocusHandledRef.current?.();
    }
    scheduleFitRef.current?.();
  }, [autoFocus, isPanelOpen]);

  useEffect(() => {
    const terminal = terminalRef.current;
    if (!terminal) {
      return;
    }
    writeTerminalSessionStatusNotice({
      lastNotice: lastStatusNoticeRef,
      session,
      terminal,
    });
  }, [session]);

  useEffect(() => {
    const terminal = terminalRef.current;
    if (!terminal) {
      return;
    }
    terminal.options.theme = buildTerminalTheme();
  }, [preferredTheme, appThemeEpoch]);

  return (
    <div
      className="relative flex h-full min-h-0 w-full flex-col overflow-hidden bg-sidebar p-2"
      onPointerDown={handleTerminalPointerDown}
      onPointerMove={handleTerminalPointerMove}
      onPointerUp={handleTerminalPointerRelease}
      onPointerCancel={handleTerminalPointerCancel}
      onTouchStart={handleTerminalTouchStart}
      onTouchMove={handleTerminalTouchMove}
      onTouchEnd={handleTerminalTouchEnd}
      onTouchCancel={handleTerminalTouchCancel}
    >
      <div
        ref={containerRef}
        className="min-h-0 w-full flex-1 overflow-hidden"
      />
      {touchSelectionHandles ? (
        <>
          {(["start", "end"] as const).map((handle) => {
            const point = touchSelectionHandles[handle];
            return (
              <button
                key={handle}
                type="button"
                aria-label={`Adjust selection ${handle}`}
                className="absolute z-20 w-10 -translate-x-1/2 touch-none bg-transparent md:hidden"
                style={{
                  height: point.cellHeight + 24,
                  left: point.x,
                  top: handle === "start" ? point.y - 24 : point.y,
                }}
                onPointerDown={(event) =>
                  handleSelectionHandlePointerDown(handle, event)
                }
                onPointerMove={handleSelectionHandlePointerMove}
                onPointerUp={handleSelectionHandlePointerRelease}
                onPointerCancel={handleSelectionHandlePointerRelease}
              >
                {handle === "start" ? (
                  <>
                    <span className="absolute bottom-0 left-1/2 top-1.5 w-0.5 -translate-x-1/2 bg-primary" />
                    <span className="absolute left-1/2 top-0 size-3 -translate-x-1/2 rounded-full bg-primary ring-2 ring-sidebar" />
                  </>
                ) : (
                  <>
                    <span className="absolute bottom-1.5 left-1/2 top-0 w-0.5 -translate-x-1/2 bg-primary" />
                    <span className="absolute bottom-0 left-1/2 size-3 -translate-x-1/2 rounded-full bg-primary ring-2 ring-sidebar" />
                  </>
                )}
              </button>
            );
          })}
        </>
      ) : null}
      <TerminalPasteMenu
        anchor={pasteAnchor}
        onDismiss={dismissTerminalPasteMenu}
        onPaste={() => void handleTerminalPaste()}
      />
      <TimelineSelectionMenu
        selection={activeSelection}
        onCopy={handleSelectionCopy}
        onAddToChat={
          onSelectionAddToChat === undefined
            ? undefined
            : handleSelectionAddToChat
        }
        onDismiss={clearTerminalSelection}
      />
    </div>
  );
}
