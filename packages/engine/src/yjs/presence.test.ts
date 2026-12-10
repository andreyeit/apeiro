// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { newId, type ShapeElement, type Vec2 } from '@apeiro/core';
import { BoardEditor } from '@apeiro/editor';
import * as Y from 'yjs';
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate } from 'y-protocols/awareness';
import { bindYjs } from '../yjs';
import { stubCanvas } from '../testing/fake-renderer';
import { mountedBoard } from '../testing/mounted-board';

vi.mock('@apeiro/renderer', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  createRenderer: async (options: never) =>
    (await import('../testing/fake-renderer')).fakeRenderer(options),
}));

const cleanups: Array<() => void> = [];
/** Where the overlays drew (`translate`): remote cursors, on a board without a selection. */
let translations: Vec2[] = [];
beforeEach(() => {
  translations = stubCanvas();
  vi.useFakeTimers({
    toFake: [
      'setTimeout',
      'clearTimeout',
      'requestAnimationFrame',
      'cancelAnimationFrame',
      'performance',
    ],
  });
});
afterEach(() => {
  for (const dispose of cleanups.splice(0).reverse()) dispose();
  vi.useRealTimers();
});

const rectangle = (id: string, x = 0): ShapeElement => ({
  id,
  type: 'rect',
  x,
  y: 0,
  width: 100,
  height: 100,
  rotation: 0,
  z: 0,
  fill: 0,
  stroke: 0,
  strokeWidth: 0,
  radius: 0,
});

/** A participant: a mounted board bound to its own document and Awareness. */
async function participant(name: string) {
  const document = new Y.Doc();
  const awareness = new Awareness(document);
  const mounted = await mountedBoard();
  bindYjs(mounted.board, { document, awareness, user: { name, color: '#ff0000' } });
  cleanups.push(() => {
    mounted.destroy();
    awareness.destroy();
    document.destroy();
  });
  return { ...mounted, awareness, document, clientId: document.clientID };
}
type Participant = Awaited<ReturnType<typeof participant>>;

/** Relays Awareness between two participants as a provider would, at once. */
function connect(first: Participant, second: Participant) {
  for (const [sender, receiver] of [
    [first, second],
    [second, first],
  ] as const) {
    const relay = (
      { added, updated, removed }: { added: number[]; updated: number[]; removed: number[] },
      origin: unknown,
    ) => {
      if (origin === receiver) return;
      applyAwarenessUpdate(
        receiver.awareness,
        encodeAwarenessUpdate(sender.awareness, [...added, ...updated, ...removed]),
        sender,
      );
    };
    sender.awareness.on('update', relay);
    cleanups.push(() => sender.awareness.off('update', relay));
    applyAwarenessUpdate(
      receiver.awareness,
      encodeAwarenessUpdate(sender.awareness, [sender.clientId]),
      sender,
    );
  }
}

/** Relays document updates between two participants, at once. */
function shareDocument(first: Participant, second: Participant) {
  for (const [sender, receiver] of [
    [first, second],
    [second, first],
  ] as const) {
    const relay = (update: Uint8Array, origin: unknown) => {
      if (origin !== receiver) Y.applyUpdate(receiver.document, update, sender);
    };
    sender.document.on('update', relay);
    cleanups.push(() => sender.document.off('update', relay));
  }
}

async function pair() {
  const alice = await participant('Alice');
  const bob = await participant('Bob');
  connect(alice, bob);
  return { alice, bob };
}

describe('presence', () => {
  test('publishes the pointer about 30 times a second, the latest point last, leaving at once', async () => {
    const { alice, bob } = await pair();
    vi.advanceTimersByTime(100);
    let published = 0;
    alice.awareness.on('update', (_: unknown, origin: unknown) => {
      if (origin === 'local') published++;
    });
    // A 144 Hz mouse would report more often still; one event per millisecond for 100 ms.
    for (let step = 1; step <= 100; step++) {
      alice.pointerMove(step, step * 2);
      vi.advanceTimersByTime(1);
    }
    expect(published).toBeGreaterThanOrEqual(3);
    expect(published).toBeLessThanOrEqual(5);
    vi.advanceTimersByTime(40);
    expect(bob.board.presence.cursorOf(alice.clientId)).toEqual({ x: 100, y: 200 });
    const before = published;
    alice.pointerMove(5, 5);
    alice.pointerLeave();
    // The point just before leaving waits its turn; leaving doesn't, and replaces it.
    expect(published).toBe(before + 1);
    expect(bob.board.presence.cursorOf(alice.clientId)).toBeNull();
    vi.advanceTimersByTime(100);
    expect(published).toBe(before + 1);
  });

  test('lists participants by who they are, and reports pointer moves apart', async () => {
    const { alice, bob } = await pair();
    const peers = bob.board.presence.peers;
    expect(peers).toEqual([
      { clientId: alice.clientId, user: { name: 'Alice', color: '#ff0000' }, selection: [] },
    ]);
    let listed = 0;
    let moved = 0;
    bob.board.on('presence', () => listed++);
    bob.board.on('peerMotion', () => moved++);
    alice.pointerMove(30, 40);
    vi.advanceTimersByTime(40);
    expect(bob.board.presence.cursorOf(alice.clientId)).toEqual({ x: 30, y: 40 });
    expect(bob.board.presence.peers).toBe(peers);
    expect([listed, moved]).toEqual([0, 1]);
    alice.board.elements.add([rectangle('a')]); // selects it
    expect(bob.board.presence.peers).not.toBe(peers);
    expect(bob.board.presence.peers[0]?.selection).toEqual(['a']);
    expect(bob.board.isElementLocked('a')).toBe(true);
    expect(listed).toBe(1);
  });

  test('hides this pointer from the others on request', async () => {
    const { alice, bob } = await pair();
    alice.pointerMove(10, 20);
    vi.advanceTimersByTime(40);
    alice.board.presence.setCursorHidden(true);
    expect(alice.board.presence.cursorHidden).toBe(true);
    expect(bob.board.presence.cursorOf(alice.clientId)).toBeNull();
    alice.pointerMove(30, 40);
    vi.advanceTimersByTime(40);
    expect(bob.board.presence.cursorOf(alice.clientId)).toBeNull();
    // The pointer still works on the hiding board (pasting lands under it).
    expect(alice.board.pointer).toEqual({ x: 30, y: 40 });
    alice.board.presence.setCursorHidden(false);
    expect(bob.board.presence.cursorOf(alice.clientId)).toEqual({ x: 30, y: 40 });
  });

  test('shares the view and follows a participant until the camera is moved otherwise', async () => {
    const { alice, bob } = await pair();
    alice.board.camera.set({ x: 1000, y: 500, zoom: 2 });
    vi.advanceTimersByTime(40);
    const view = { minX: 1000, minY: 500, maxX: 1400, maxY: 800 };
    expect(bob.board.presence.viewOf(alice.clientId)).toEqual(view);
    const following: Array<number | null> = [];
    bob.board.on('follow', () => following.push(bob.board.presence.following));
    bob.board.presence.follow(alice.clientId);
    // The same size of view: Bob sees exactly what Alice sees.
    expect(bob.board.camera.bounds()).toEqual(view);
    expect(bob.board.camera.source).toBe('follow');
    alice.board.camera.set({ x: 2000 });
    vi.advanceTimersByTime(40);
    expect(bob.board.camera.x).toBe(2000);
    // Bob scrolls: following ends, the camera stays where he put it.
    bob.wheel(40, 0);
    expect(bob.board.camera.source).toBe('user');
    expect(following).toEqual([alice.clientId, null]);
    alice.board.camera.set({ x: 0 });
    vi.advanceTimersByTime(40);
    expect(bob.board.camera.x).toBe(2020);
    // The API moving the camera ends it too, and so does the participant leaving.
    bob.board.presence.follow(alice.clientId);
    bob.board.camera.set({ zoom: 1 });
    bob.board.presence.follow(alice.clientId);
    alice.awareness.setLocalState(null);
    expect(following).toEqual([alice.clientId, null, alice.clientId, null, alice.clientId, null]);
    bob.board.presence.follow(alice.clientId); // no longer here: ignored
    expect(bob.board.presence.following).toBeNull();
  });

  test('remote cursors glide between messages instead of jumping', async () => {
    const { alice } = await pair();
    alice.pointerMove(0, 0);
    vi.advanceTimersByTime(100);
    // The first point is shown where it is, without flying across the board.
    expect(translations.at(-1)).toEqual({ x: 0, y: 0 });
    alice.pointerMove(100, 0);
    vi.advanceTimersByTime(50);
    const halfway = translations.at(-1)!;
    expect(halfway.x).toBeGreaterThan(20);
    expect(halfway.x).toBeLessThan(80);
    vi.advanceTimersByTime(200);
    expect(translations.at(-1)).toEqual({ x: 100, y: 0 });
  });

  test('the cursor of a participant dragging an element stays on it as its moves arrive', async () => {
    const { alice, bob } = await pair();
    shareDocument(alice, bob);
    alice.board.elements.add([rectangle('a')]); // selected
    vi.advanceTimersByTime(100);
    const drawnCursor = () => {
      bob.board.overlay!.request();
      vi.advanceTimersByTime(16);
      return translations.at(-1);
    };
    alice.pointerMove(50, 50);
    vi.advanceTimersByTime(200);
    alice.pointerDown(50, 50);
    alice.pointerMove(60, 50);
    expect(bob.board.scene.bounds(['a'])?.minX).toBe(10);
    // Taken onto the element, the cursor catches up with it instead of jumping there.
    const taken = drawnCursor()!;
    expect(taken.x).toBeGreaterThan(50);
    expect(taken.x).toBeLessThan(60);
    vi.advanceTimersByTime(200);
    expect(drawnCursor()).toEqual({ x: 60, y: 50 });
    // The move arrives at once, the pointer's message only up to 33 ms later: the cursor
    // is drawn on the element meanwhile, not behind it.
    alice.pointerMove(140, 50); // goes out at once
    alice.pointerMove(150, 50); // waits its turn
    expect(bob.board.scene.bounds(['a'])?.minX).toBe(100);
    expect(bob.board.presence.cursorOf(alice.clientId)).toEqual({ x: 140, y: 50 });
    expect(drawnCursor()).toEqual({ x: 150, y: 50 });
    // Let go: the cursor goes on from there, as usual.
    alice.pointerUp(150, 50);
    alice.pointerMove(170, 50);
    vi.advanceTimersByTime(40);
    expect(drawnCursor()!.x).toBeLessThan(170);
    vi.advanceTimersByTime(200);
    expect(drawnCursor()).toEqual({ x: 170, y: 50 });
  });

  test('a selection of a thousand elements fits in a 64 KB presence message', () => {
    const document = new Y.Doc();
    const awareness = new Awareness(document);
    const board = new BoardEditor();
    cleanups.push(() => {
      board.destroy();
      awareness.destroy();
      document.destroy();
    });
    bindYjs(board, { document, awareness, user: { name: 'Alice', color: '#ff0000' } });
    board.elements.add(Array.from({ length: 1000 }, (_, index) => rectangle(newId('s'), index)));
    expect(board.selection.ids).toHaveLength(1000);
    const bytes = encodeAwarenessUpdate(awareness, [document.clientID]).byteLength;
    expect(bytes).toBeLessThan(48 * 1024);
  });
});
