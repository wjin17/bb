import { TERMINAL_DATA_MAX_BYTES } from "@bb/domain";
import { Terminal } from "@xterm/xterm";
import { describe, expect, it, vi } from "vitest";
import {
  buildTerminalThemeFromCssColors,
  decodeTerminalOutputBytes,
  encodeTerminalInputChunks,
  findTerminalUrlAtCell,
  focusTerminalFromTouchRelease,
  forwardTerminalData,
  isTerminalSoftwareKeyboardVisible,
  loadOptionalTerminalWebglAddon,
  loadTerminalWebglRenderer,
  moveTerminalSelectionHandle,
  resolveTerminalTouchTapAction,
  shouldFocusTerminalAfterAsyncMount,
  shouldStartTerminalTouchPointerGesture,
  startTerminalTouchFocusGesture,
  TERMINAL_ALLOW_PROPOSED_API,
  TERMINAL_FONT_FAMILY,
  TERMINAL_UNICODE_VERSION,
  terminalBufferCellFromScreenPoint,
  terminalCursorScreenPoint,
  terminalSelectionHandlePoint,
  terminalSelectionRangeFromCells,
  terminalTouchSelectionRect,
  terminalTouchSelectionAnchorFromPoint,
  terminalWordRangeAtCell,
  writeTerminalOutput,
  updateTerminalTouchFocusGesture,
} from "./ThreadTerminalView";

function startTouchFocusGesture() {
  const gesture = startTerminalTouchFocusGesture(
    [{ identifier: 1, x: 40, y: 80 }],
    100,
  );
  if (gesture === null) {
    throw new Error("Expected one touch to start a focus gesture");
  }
  return gesture;
}

describe("terminal async mount focus", () => {
  it("preserves focus that moved to the composer while xterm loaded", () => {
    expect(
      shouldFocusTerminalAfterAsyncMount({
        currentFocusIsAvailable: true,
        hasExplicitFocusRequest: false,
        focusMovedDuringMount: true,
        isPanelOpen: true,
      }),
    ).toBe(false);
  });

  it("does not let an explicit request override a newer focus target", () => {
    expect(
      shouldFocusTerminalAfterAsyncMount({
        currentFocusIsAvailable: true,
        hasExplicitFocusRequest: true,
        focusMovedDuringMount: true,
        isPanelOpen: true,
      }),
    ).toBe(false);
  });

  it("focuses an opened terminal when focus stayed on its trigger", () => {
    expect(
      shouldFocusTerminalAfterAsyncMount({
        currentFocusIsAvailable: true,
        hasExplicitFocusRequest: true,
        focusMovedDuringMount: false,
        isPanelOpen: true,
      }),
    ).toBe(true);
  });

  it("preserves a composer that was focused before xterm started mounting", () => {
    expect(
      shouldFocusTerminalAfterAsyncMount({
        currentFocusIsAvailable: true,
        hasExplicitFocusRequest: false,
        focusMovedDuringMount: false,
        isPanelOpen: true,
      }),
    ).toBe(false);
  });

  it("focuses the terminal when its initiating trigger unmounted", () => {
    expect(
      shouldFocusTerminalAfterAsyncMount({
        currentFocusIsAvailable: false,
        hasExplicitFocusRequest: false,
        focusMovedDuringMount: true,
        isPanelOpen: true,
      }),
    ).toBe(true);
  });

  it("does not focus a terminal after its panel closes", () => {
    expect(
      shouldFocusTerminalAfterAsyncMount({
        currentFocusIsAvailable: false,
        hasExplicitFocusRequest: true,
        focusMovedDuringMount: false,
        isPanelOpen: false,
      }),
    ).toBe(false);
  });
});

describe("terminal touch focus", () => {
  it("focuses the terminal after a tap", () => {
    const focus = vi.fn();

    expect(
      focusTerminalFromTouchRelease({
        changedTouches: [{ identifier: 1, x: 43, y: 84 }],
        focus,
        gesture: startTouchFocusGesture(),
        handledByPointerEvents: false,
        releasedAt: 200,
        remainingTouchCount: 0,
      }),
    ).toBe(true);
    expect(focus).toHaveBeenCalledOnce();
  });

  it("does not focus after a drag returns near its start", () => {
    const focus = vi.fn();
    const gesture = updateTerminalTouchFocusGesture(startTouchFocusGesture(), [
      { identifier: 1, x: 40, y: 120 },
    ]);

    expect(
      focusTerminalFromTouchRelease({
        changedTouches: [{ identifier: 1, x: 40, y: 81 }],
        focus,
        gesture,
        handledByPointerEvents: false,
        releasedAt: 200,
        remainingTouchCount: 0,
      }),
    ).toBe(false);
    expect(focus).not.toHaveBeenCalled();
  });

  it("does not focus after a long press", () => {
    const focus = vi.fn();

    expect(
      focusTerminalFromTouchRelease({
        changedTouches: [{ identifier: 1, x: 40, y: 80 }],
        focus,
        gesture: startTouchFocusGesture(),
        handledByPointerEvents: false,
        releasedAt: 800,
        remainingTouchCount: 0,
      }),
    ).toBe(false);
    expect(focus).not.toHaveBeenCalled();
  });

  it("invalidates the gesture when another touch starts", () => {
    expect(
      updateTerminalTouchFocusGesture(startTouchFocusGesture(), [
        { identifier: 1, x: 40, y: 80 },
        { identifier: 2, x: 80, y: 80 },
      ]),
    ).toBeNull();
  });

  it("does not focus when pointer events handled the touch", () => {
    const focus = vi.fn();

    expect(
      focusTerminalFromTouchRelease({
        changedTouches: [{ identifier: 1, x: 43, y: 84 }],
        focus,
        gesture: startTouchFocusGesture(),
        handledByPointerEvents: true,
        releasedAt: 200,
        remainingTouchCount: 0,
      }),
    ).toBe(false);
    expect(focus).not.toHaveBeenCalled();
  });

  it("only starts a pointer gesture for the first primary touch", () => {
    expect(shouldStartTerminalTouchPointerGesture(null, true)).toBe(true);
    expect(shouldStartTerminalTouchPointerGesture(null, false)).toBe(false);
    expect(shouldStartTerminalTouchPointerGesture(1, true)).toBe(false);
  });
});

describe("terminal output encoding", () => {
  it("splits large paste input at the wire limit without losing UTF-8 bytes", () => {
    const input = `${"a".repeat(TERMINAL_DATA_MAX_BYTES - 1)}🙂tail`;
    const chunks = encodeTerminalInputChunks(input);
    const decoded = Buffer.concat(
      chunks.map((chunk) => Buffer.from(chunk, "base64")),
    );

    expect(chunks).toHaveLength(2);
    expect(
      chunks.every(
        (chunk) =>
          Buffer.from(chunk, "base64").byteLength <= TERMINAL_DATA_MAX_BYTES,
      ),
    ).toBe(true);
    expect(decoded.toString("utf8")).toBe(input);
  });

  it("keeps UTF-8 bytes intact when a glyph spans output chunks", () => {
    const encoded = new TextEncoder().encode("🙂");
    const first = decodeTerminalOutputBytes(
      Buffer.from(encoded.subarray(0, 2)).toString("base64"),
    );
    const second = decodeTerminalOutputBytes(
      Buffer.from(encoded.subarray(2)).toString("base64"),
    );
    const decoder = new TextDecoder();

    expect(
      decoder.decode(first, { stream: true }) + decoder.decode(second),
    ).toBe("🙂");
  });

  it("does not send terminal protocol replies generated by replayed output", async () => {
    const terminal = new Terminal({ cols: 80, rows: 24 });
    const onInput = vi.fn<(dataBase64: string) => void>();
    const onUserInput = vi.fn();
    const replayWriteState = { suppressedWriteCount: 0 };
    terminal.onData((data) => {
      forwardTerminalData({
        data,
        onInput,
        onUserInput,
        replayWriteState,
        sessionStatus: "running",
      });
    });

    writeTerminalOutput({
      data: "\u001b[6n",
      isReplay: true,
      replayWriteState,
      terminal,
    });
    await new Promise<void>((resolve) => terminal.write("", resolve));

    expect(onInput).not.toHaveBeenCalled();
    expect(onUserInput).not.toHaveBeenCalled();

    writeTerminalOutput({
      data: "\u001b[6n",
      isReplay: false,
      replayWriteState,
      terminal,
    });
    await new Promise<void>((resolve) => terminal.write("", resolve));

    expect(onInput).toHaveBeenCalledOnce();
    const encodedReply = onInput.mock.calls[0]?.[0];
    if (encodedReply === undefined) {
      throw new Error("Expected xterm to emit a cursor-position reply");
    }
    expect(Buffer.from(encodedReply, "base64").toString("utf8")).toBe(
      "\u001b[1;1R",
    );
    expect(onUserInput).toHaveBeenCalledOnce();
    expect(replayWriteState.suppressedWriteCount).toBe(0);
    terminal.dispose();
  });

  it("enables the proposed xterm API required by the Unicode addon", () => {
    expect(TERMINAL_ALLOW_PROPOSED_API).toBe(true);
    expect(TERMINAL_UNICODE_VERSION).toBe("11");
  });

  it("prefers installed Nerd Font families before system monospace fallbacks", () => {
    expect(TERMINAL_FONT_FAMILY).toContain("Nerd Font");
    expect(TERMINAL_FONT_FAMILY).toContain("ui-monospace");
  });
});

describe("mobile terminal interaction", () => {
  it("resolves the tap gesture from terminal focus and selection state", () => {
    expect(
      resolveTerminalTouchTapAction({
        hasSelection: false,
        isKeyboardVisible: false,
        isUrl: false,
      }),
    ).toBe("focus");
    expect(
      resolveTerminalTouchTapAction({
        hasSelection: false,
        isKeyboardVisible: true,
        isUrl: false,
      }),
    ).toBe("show-paste");
    expect(
      resolveTerminalTouchTapAction({
        hasSelection: true,
        isKeyboardVisible: true,
        isUrl: false,
      }),
    ).toBe("dismiss-selection");
    expect(
      resolveTerminalTouchTapAction({
        hasSelection: true,
        isKeyboardVisible: true,
        isUrl: true,
      }),
    ).toBe("open-url");
  });

  it("distinguishes a visible software keyboard from terminal focus", () => {
    expect(
      isTerminalSoftwareKeyboardVisible({
        layoutViewportHeight: 800,
        visualViewportHeight: 480,
        visualViewportOffsetTop: 0,
      }),
    ).toBe(true);
    expect(
      isTerminalSoftwareKeyboardVisible({
        layoutViewportHeight: 800,
        visualViewportHeight: 800,
        visualViewportOffsetTop: 0,
      }),
    ).toBe(false);
  });

  it("maps a screen point to the active terminal buffer", () => {
    expect(
      terminalBufferCellFromScreenPoint({
        clientX: 150,
        clientY: 75,
        cols: 10,
        rows: 5,
        screenRect: {
          bottom: 100,
          height: 100,
          left: 100,
          right: 200,
          top: 0,
          width: 100,
        },
        viewportY: 20,
      }),
    ).toEqual({ column: 5, row: 23 });
  });

  it("positions the paste menu above the visible terminal cursor", () => {
    expect(
      terminalCursorScreenPoint({
        baseY: 20,
        cols: 10,
        cursorX: 4,
        cursorY: 2,
        rows: 5,
        screenRect: {
          height: 100,
          left: 100,
          top: 50,
          width: 200,
        },
        viewportY: 20,
      }),
    ).toEqual({ x: 190, y: 90 });
  });

  it("falls back when the terminal cursor is outside the viewport", () => {
    expect(
      terminalCursorScreenPoint({
        baseY: 20,
        cols: 10,
        cursorX: 4,
        cursorY: 2,
        rows: 5,
        screenRect: {
          height: 100,
          left: 100,
          top: 50,
          width: 200,
        },
        viewportY: 23,
      }),
    ).toBeNull();
  });

  it("builds forward and reverse terminal selections", () => {
    expect(
      terminalSelectionRangeFromCells(
        { column: 8, row: 4 },
        { column: 2, row: 3 },
        10,
      ),
    ).toEqual({ column: 2, length: 17, row: 3 });
  });

  it("finds a tapped URL across wrapped terminal rows", async () => {
    const terminal = new Terminal({ cols: 20, rows: 5 });
    await new Promise<void>((resolve) => {
      terminal.write("open https://example.com/oauth?code=123", resolve);
    });

    expect(terminal.buffer.active.getLine(1)?.isWrapped).toBe(true);
    expect(
      findTerminalUrlAtCell(terminal.buffer.active, terminal.cols, {
        column: 5,
        row: 1,
      }),
    ).toBe("https://example.com/oauth?code=123");
    terminal.dispose();
  });

  it("selects the touched word across wrapped terminal rows", async () => {
    const terminal = new Terminal({ cols: 20, rows: 5 });
    await new Promise<void>((resolve) => {
      terminal.write("open https://example.com/oauth?code=123 next", resolve);
    });

    expect(
      terminalWordRangeAtCell(terminal.buffer.active, terminal.cols, {
        column: 5,
        row: 1,
      }),
    ).toEqual({
      start: { column: 5, row: 0 },
      end: { column: 18, row: 1 },
    });
    terminal.dispose();
  });

  it("positions selection handles at the visible cell boundaries", () => {
    const geometry = {
      containerRect: { left: 90, top: 10 },
      position: { column: 4, row: 22 },
      screenRect: { height: 100, left: 100, top: 20, width: 200 },
      terminal: {
        buffer: { active: { viewportY: 20 } },
        cols: 10,
        rows: 5,
      },
    };

    expect(
      terminalSelectionHandlePoint({
        ...geometry,
        edge: "start",
      }),
    ).toEqual({ cellHeight: 20, x: 90, y: 50 });
    expect(
      terminalSelectionHandlePoint({
        ...geometry,
        edge: "end",
      }),
    ).toEqual({ cellHeight: 20, x: 110, y: 50 });
  });

  it("swaps selection handle roles when an endpoint crosses the other", () => {
    expect(
      moveTerminalSelectionHandle(
        "end",
        {
          start: { column: 4, row: 2 },
          end: { column: 8, row: 2 },
        },
        { column: 2, row: 2 },
        10,
      ),
    ).toEqual({
      handle: "start",
      range: {
        start: { column: 2, row: 2 },
        end: { column: 4, row: 2 },
      },
    });
    expect(
      moveTerminalSelectionHandle(
        "start",
        {
          start: { column: 2, row: 2 },
          end: { column: 4, row: 2 },
        },
        { column: 7, row: 2 },
        10,
      ),
    ).toEqual({
      handle: "end",
      range: {
        start: { column: 4, row: 2 },
        end: { column: 7, row: 2 },
      },
    });
  });

  it("keeps the selection menu outside both grabbers", () => {
    expect(
      terminalTouchSelectionRect({
        range: {
          start: { column: 4, row: 21 },
          end: { column: 7, row: 22 },
        },
        screenRect: { height: 100, left: 100, top: 50, width: 200 },
        terminal: {
          buffer: { active: { viewportY: 20 } },
          cols: 10,
          rows: 5,
        },
      }),
    ).toEqual({
      bottom: 134,
      height: 88,
      left: 100,
      right: 300,
      top: 46,
      width: 200,
    });
  });

  it("keeps the selection menu clear of the dragged handle", () => {
    expect(terminalTouchSelectionAnchorFromPoint({ x: 80, y: 120 })).toEqual({
      point: { x: 80, y: 92 },
      side: "top",
    });
    expect(terminalTouchSelectionAnchorFromPoint({ x: 80, y: 20 })).toEqual({
      point: { x: 80, y: 48 },
      side: "bottom",
    });
  });
});

describe("buildTerminalThemeFromCssColors", () => {
  it("paints the terminal canvas and cursor cutout with the sidebar surface", () => {
    const get = vi.fn((name: string) => name);

    const theme = buildTerminalThemeFromCssColors(get);

    expect(theme.background).toBe("--sidebar");
    expect(theme.cursorAccent).toBe("--sidebar");
  });
});

describe("loadTerminalWebglRenderer", () => {
  it("continues without WebGL when the optional module fails to load", async () => {
    const importAddon = vi.fn().mockRejectedValue(new Error("chunk failed"));

    await expect(
      loadOptionalTerminalWebglAddon(importAddon),
    ).resolves.toBeNull();
  });

  it("loads the accelerated renderer and falls back when its context is lost", () => {
    let onContextLoss = () => {};
    const addon = {
      activate: vi.fn(),
      dispose: vi.fn(),
      onContextLoss: vi.fn((listener: () => void) => {
        onContextLoss = listener;
        return { dispose: vi.fn() };
      }),
    };
    const terminal = { loadAddon: vi.fn() };

    expect(loadTerminalWebglRenderer(terminal, () => addon)).toBe(true);
    expect(terminal.loadAddon).toHaveBeenCalledWith(addon);

    onContextLoss();

    expect(addon.dispose).toHaveBeenCalledOnce();
  });

  it("keeps the DOM renderer when WebGL addon registration fails", () => {
    const addon = {
      activate: vi.fn(),
      dispose: vi.fn(),
      onContextLoss: vi.fn(() => ({ dispose: vi.fn() })),
    };
    const terminal = {
      loadAddon: vi.fn(() => {
        throw new Error("WebGL unavailable");
      }),
    };

    expect(loadTerminalWebglRenderer(terminal, () => addon)).toBe(false);
    expect(addon.dispose).toHaveBeenCalledOnce();
  });
});
