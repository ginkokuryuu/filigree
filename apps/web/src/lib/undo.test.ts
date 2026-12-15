import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UNDO_MS, undoToast } from "./undo";

vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(() => "t1"), { dismiss: vi.fn() }) }));

/** The options of the last toast shown. */
const lastOptions = () => vi.mocked(toast).mock.lastCall?.[1] as { duration: number; action: { label: string; onClick: () => void } };

let toaster: HTMLElement;
let undoButton: HTMLButtonElement;

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  // Sonner's list, with a focusable Undo in it, as the toast renders it.
  toaster = document.createElement("section");
  toaster.setAttribute("data-sonner-toaster", "");
  undoButton = document.createElement("button");
  toaster.append(undoButton);
  document.body.append(toaster);
});
afterEach(() => {
  toaster.remove();
  vi.useRealTimers();
});

describe("undoToast (final review B-I1)", () => {
  it("shows the toast with Undo for as long as its own window, which ends with dismiss and onExpire", () => {
    const onExpire = vi.fn();
    undoToast("Moved WEB-7 to Trash", vi.fn(), { onExpire });
    expect(toast).toHaveBeenCalledWith("Moved WEB-7 to Trash", expect.objectContaining({ duration: Infinity }));
    expect(lastOptions().action.label).toBe("Undo");
    vi.advanceTimersByTime(UNDO_MS - 1);
    expect(onExpire).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onExpire).toHaveBeenCalledTimes(1);
    expect(toast.dismiss).toHaveBeenCalledWith("t1");
  });

  it("the window pauses while the toast holds the focus (a keyboard user on Undo), and runs on after", () => {
    const onExpire = vi.fn();
    undoToast("Deleted the view Mine", vi.fn(), { onExpire });
    vi.advanceTimersByTime(UNDO_MS / 2);
    undoButton.focus();
    vi.advanceTimersByTime(UNDO_MS * 3);
    expect(onExpire).not.toHaveBeenCalled();
    undoButton.blur();
    vi.advanceTimersByTime(UNDO_MS / 2);
    expect(onExpire).toHaveBeenCalledTimes(1);
  });

  it("Undo runs onUndo and ends the window; dismiss ends it without either", () => {
    const onUndo = vi.fn();
    const onExpire = vi.fn();
    undoToast("Archived WEB-7", onUndo, { onExpire });
    lastOptions().action.onClick();
    expect(onUndo).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(UNDO_MS * 2);
    expect(onExpire).not.toHaveBeenCalled();

    const other = undoToast("Archived WEB-8", onUndo, { onExpire });
    other.dismiss();
    vi.advanceTimersByTime(UNDO_MS * 2);
    expect(onExpire).not.toHaveBeenCalled();
    expect(onUndo).toHaveBeenCalledTimes(1);
  });
});
