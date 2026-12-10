import { BoardEditor, type BoardEditorOptions } from '@apeiro/editor';

/**
 * A board mounted into the page, and input on it. Needs the renderer mocked with
 * `fakeRenderer` and `stubCanvas` (see `fake-renderer.ts`).
 */
export async function mountedBoard(options: BoardEditorOptions = {}) {
  const board = new BoardEditor({ smoothCamera: false, ...options });
  const host = document.createElement('div');
  document.body.append(host);
  await board.mount(host);
  const stage = host.querySelector<HTMLElement>('.ap-stage')!;
  return {
    board,
    /** The pointer moved to a page point (the board's box starts at 0, 0 in happy-dom). */
    pointerMove(clientX: number, clientY: number) {
      stage.dispatchEvent(new PointerEvent('pointermove', { clientX, clientY }));
    },
    pointerLeave() {
      stage.dispatchEvent(new PointerEvent('pointerleave'));
    },
    /** The main button pressed and released at a page point. */
    pointerDown(clientX: number, clientY: number) {
      stage.dispatchEvent(
        new PointerEvent('pointerdown', { clientX, clientY, button: 0, buttons: 1, bubbles: true }),
      );
    },
    pointerUp(clientX: number, clientY: number) {
      stage.dispatchEvent(
        new PointerEvent('pointerup', { clientX, clientY, button: 0, buttons: 0, bubbles: true }),
      );
    },
    /** Scrolls the board with the wheel, which pans it. */
    wheel(deltaX: number, deltaY: number) {
      stage.dispatchEvent(new WheelEvent('wheel', { deltaX, deltaY, cancelable: true }));
    },
    destroy() {
      board.destroy();
      host.remove();
    },
  };
}
