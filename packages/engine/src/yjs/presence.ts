import { clamp, type Box, type Vec2 } from '@apeiro/core';
import type { BoardEditor, OverlayLayer, PeerState, PresenceUser } from '@apeiro/editor';
import { presenceCursor } from './presence-cursor';
/** Structural interface accepted by standard Yjs providers; no protocol import is required. */
export interface PresenceAwareness {
  readonly clientID: number;
  getLocalState(): Record<string, unknown> | null;
  getStates(): Map<number, Record<string, unknown>>;
  setLocalState(state: Record<string, unknown> | null): void;
  setLocalStateField(field: string, value: unknown): void;
  on(event: 'change', listener: () => void): void;
  off(event: 'change', listener: () => void): void;
}

/** A participant's field in Awareness, `apeiro:<name>`. */
interface PresenceField {
  user: PresenceUser;
  /** Pointer on the board (world point); null off the board or hidden. */
  cursor: Vec2 | null;
  /** The part of the board in view (world box); null while the board isn't shown. */
  view: Box | null;
  /** Selected element ids: reserved for this participant. */
  selection: string[];
  /**
   * When each element of `selection` was claimed (a Lamport clock, shared by the elements
   * selected together): the earliest claim owns an element, then the lowest client id.
   */
  claims: number[];
  /**
   * While the selection is dragged or resized: where the pointer is on it, as a share of its
   * bounds (0..1 inside). The others draw the cursor there on their copy of the elements, so
   * it stays on them as their moves arrive (sooner and more often than this message). Null
   * otherwise; older versions leave it out.
   */
  anchor?: Vec2 | null;
}

/**
 * Shortest time between two publications of the pointer and the view: about 30 a second,
 * however fast the mouse reports. Selection changes and leaving the board go out at once.
 */
const PUBLISH_INTERVAL_MS = 33;
/**
 * A remote cursor glides to each new point in the time its previous message took to come,
 * kept within these bounds: smooth motion with a delay of about one message.
 */
const GLIDE_MIN_MS = 8;
const GLIDE_MAX_MS = 120;
/**
 * A cursor taken onto the selection its participant drags catches up with its point there in
 * this time, moving along with the selection meanwhile: it was gliding behind, and the
 * elements' moves may come later than the pointer's (a server that stores them first).
 */
const CATCH_UP_MS = 120;
const DEFAULT_COLOR = '#2563eb';

/** World coordinates to 1/100 of a unit (a third of a pixel at the highest zoom): shorter messages. */
const round = (value: number) => Math.round(value * 100) / 100;
const finite = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value);

function readPoint(value: unknown): Vec2 | null {
  const point = value as Partial<Vec2> | null | undefined;
  return point && finite(point.x) && finite(point.y) ? { x: point.x, y: point.y } : null;
}

function readBox(value: unknown): Box | null {
  const box = value as Partial<Box> | null | undefined;
  return box &&
    finite(box.minX) &&
    finite(box.minY) &&
    finite(box.maxX) &&
    finite(box.maxY) &&
    box.maxX > box.minX &&
    box.maxY > box.minY
    ? { minX: box.minX, minY: box.minY, maxX: box.maxX, maxY: box.maxY }
    : null;
}

/** A cursor on its way from where it was drawn to the point that came last. */
interface Glide {
  from: Vec2;
  to: Vec2;
  /** When `to` came (performance.now). */
  start: number;
  duration: number;
}

/** Share of `box` at which `point` lies; null for a box without width or height. */
function anchorIn(box: Box, point: Vec2): Vec2 | null {
  const width = box.maxX - box.minX;
  const height = box.maxY - box.minY;
  if (!(width > 0 && height > 0)) return null;
  // A millionth of the box: exact enough for any zoom, short in the message.
  const share = (value: number) => Math.round(value * 1e6) / 1e6;
  return { x: share((point.x - box.minX) / width), y: share((point.y - box.minY) / height) };
}

const sameBox = (first: Box, second: Box) =>
  first.minX === second.minX &&
  first.minY === second.minY &&
  first.maxX === second.maxX &&
  first.maxY === second.maxY;

function glidePosition(glide: Glide, now: number): Vec2 {
  const progress = glide.duration > 0 ? Math.min(1, (now - glide.start) / glide.duration) : 1;
  return {
    x: glide.from.x + (glide.to.x - glide.from.x) * progress,
    y: glide.from.y + (glide.to.y - glide.from.y) * progress,
  };
}

/**
 * Shares this user's presence (name, pointer, view, selection) through Awareness, reports
 * the other participants to the board (`board.presence`, element reservations) and draws
 * their cursors and selections.
 */
export function bindPresence(
  board: BoardEditor,
  awareness: PresenceAwareness,
  name: string,
  initialUser: PresenceUser | undefined,
  show: boolean,
) {
  const fieldName = `apeiro:${name}`;
  let user = initialUser ?? { name: 'Anonymous', color: DEFAULT_COLOR };
  const listeners = new Set<() => void>();
  let peers: PeerState[] = [];
  let removeLayer: (() => void) | undefined;
  let visible = show;
  const cursor = presenceCursor();
  const glides = new Map<number, Glide>();
  /** Participants dragging or resizing their selection: their pointer's share of its bounds. */
  const anchors = new Map<number, Vec2>();
  /** Where a cursor was drawn on its participant's selection: it glides on from there. */
  const onSelection = new Map<number, Vec2>();
  /** A cursor just taken onto the selection: how far from its point there it was, and when. */
  const catchUps = new Map<number, { offset: Vec2; start: number }>();
  /** Bounds of this user's selection when the gesture started: a change means it is transformed. */
  let gestureBounds: Box | null = null;
  let clock = 0;
  let selectionClaims = new Map<string, number>();
  let updating = false;
  let pending = false;
  let online = awareness.getLocalState() !== null;
  let cursorHidden = board.presence.cursorHidden;
  /** What was published last, to skip repeating it (Awareness would send it again). */
  let published: { field: PresenceField; serialized: string } | null = null;
  let publishedAt = -Infinity;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const publish = () => {
    clearTimeout(timer);
    timer = undefined;
    if (awareness.getLocalState() === null) return;
    const selection = [...board.selection.ids];
    const claims = new Map<string, number>();
    let claim = 0;
    for (const id of selection) claims.set(id, selectionClaims.get(id) ?? (claim ||= ++clock));
    selectionClaims = claims;
    const pointer = cursorHidden ? null : board.pointer;
    const bounds = board.isMounted && board.camera.width > 0 ? board.camera.bounds() : null;
    const selected = selectionBounds();
    const transformed = gestureBounds && selected && !sameBox(gestureBounds, selected);
    const field: PresenceField = {
      user,
      cursor: pointer && { x: round(pointer.x), y: round(pointer.y) },
      view: bounds && {
        minX: round(bounds.minX),
        minY: round(bounds.minY),
        maxX: round(bounds.maxX),
        maxY: round(bounds.maxY),
      },
      selection,
      claims: selection.map((id) => claims.get(id)!),
      anchor: pointer && transformed ? anchorIn(selected, pointer) : null,
    };
    const serialized = JSON.stringify(field);
    if (
      published?.serialized === serialized &&
      awareness.getLocalState()?.[fieldName] === published.field
    )
      return;
    published = { field, serialized };
    publishedAt = performance.now();
    awareness.setLocalStateField(fieldName, field);
  };
  const selectionBounds = () => {
    const ids = board.selection.ids;
    return ids.length > 0 ? board.scene.bounds(ids) : null;
  };
  /** A gesture starts or ends, or the selection changes during one (e.g. the pressed element). */
  const onGesture = () => {
    gestureBounds = board.isInteracting ? selectionBounds() : null;
    publish();
  };
  /** The pointer and the view: at most every `PUBLISH_INTERVAL_MS`, the latest state last. */
  const publishSoon = () => {
    if (timer !== undefined) return;
    const wait = publishedAt + PUBLISH_INTERVAL_MS - performance.now();
    if (wait <= 0) publish();
    else timer = setTimeout(publish, wait);
  };

  const update = () => {
    if (updating) {
      pending = true;
      return;
    }
    updating = true;
    try {
      do {
        pending = false;
        const active = awareness.getLocalState() !== null;
        if (!active) {
          selectionClaims.clear();
          board.selection.clear();
        }
        const restored = active && !online;
        online = active;
        if (restored) publish();
        peers = [];
        anchors.clear();
        const owners = new Map<string, { clientId: number; order: number }>();
        for (const [clientId, state] of awareness.getStates()) {
          const value = state[fieldName] as Partial<Record<keyof PresenceField, unknown>>;
          const presenceUser = value?.user as Partial<PresenceUser> | undefined;
          if (
            !presenceUser ||
            typeof presenceUser.name !== 'string' ||
            typeof presenceUser.color !== 'string'
          )
            continue;
          const selection: string[] = [];
          const claims = Array.isArray(value.claims) ? (value.claims as unknown[]) : [];
          const ids = Array.isArray(value.selection) ? (value.selection as unknown[]) : [];
          ids.forEach((id, index) => {
            if (typeof id !== 'string') return;
            selection.push(id);
            const claim = claims[index];
            const order =
              typeof claim === 'number' && Number.isSafeInteger(claim) && claim > 0 ? claim : 0;
            clock = Math.max(clock, order);
            const previous = owners.get(id);
            // Existing claims win; simultaneous claims converge by client id.
            if (
              !previous ||
              order < previous.order ||
              (order === previous.order && clientId < previous.clientId)
            ) {
              owners.set(id, { clientId, order });
            }
          });
          if (clientId === awareness.clientID) continue;
          const anchor = readPoint(value.anchor);
          if (anchor) anchors.set(clientId, anchor);
          peers.push({
            clientId,
            user: {
              name: presenceUser.name,
              color: presenceUser.color,
              ...(typeof presenceUser.id === 'string' ? { id: presenceUser.id } : {}),
            },
            cursor: readPoint(value.cursor),
            view: readBox(value.view),
            selection,
          });
        }
        board.setLockedElements(
          [...owners]
            .filter(([, owner]) => owner.clientId !== awareness.clientID)
            .map(([id]) => id),
        );
        glideCursors();
        board.setPeers(peers);
      } while (pending);
    } finally {
      updating = false;
    }
    board.overlay?.request();
    for (const listener of listeners) listener();
  };

  /**
   * Starts each moved cursor on its way to its new point; a cursor that appears is put there,
   * and one let go of its participant's selection leaves from where it was drawn on it.
   */
  const glideCursors = () => {
    const now = performance.now();
    const present = new Set<number>();
    for (const peer of peers) {
      const target = peer.cursor;
      if (!target) continue;
      const clientId = peer.clientId;
      present.add(clientId);
      const glide = glides.get(clientId);
      const released = onSelection.has(clientId) && !anchors.has(clientId);
      if (!glide) {
        glides.set(clientId, { from: target, to: target, start: now, duration: 0 });
      } else if (glide.to.x !== target.x || glide.to.y !== target.y || released) {
        glides.set(clientId, {
          from: onSelection.get(clientId) ?? glidePosition(glide, now),
          to: target,
          start: now,
          duration: clamp(now - glide.start, GLIDE_MIN_MS, GLIDE_MAX_MS),
        });
      }
      if (!anchors.has(clientId)) {
        onSelection.delete(clientId);
        catchUps.delete(clientId);
      }
    }
    for (const clientId of glides.keys()) if (!present.has(clientId)) glides.delete(clientId);
    for (const clientId of onSelection.keys()) {
      if (present.has(clientId)) continue;
      onSelection.delete(clientId);
      catchUps.delete(clientId);
    }
  };

  /** Where a participant dragging or resizing their selection points on it, as drawn here. */
  const anchoredCursor = (peer: PeerState): Vec2 | null => {
    const anchor = anchors.get(peer.clientId);
    const box = anchor && peer.selection.length > 0 ? board.scene.bounds(peer.selection) : null;
    if (!anchor || !box) return null;
    return {
      x: box.minX + anchor.x * (box.maxX - box.minX),
      y: box.minY + anchor.y * (box.maxY - box.minY),
    };
  };

  const draw: OverlayLayer = (context, zoom) => {
    const now = performance.now();
    let moving = false;
    context.save();
    for (const peer of peers) {
      const color = /^#[0-9a-f]{6}$/i.test(peer.user.color) ? peer.user.color : DEFAULT_COLOR;
      board.overlay?.drawTintedSelection(new Set(peer.selection), color);
      const glide = glides.get(peer.clientId);
      if (!glide) continue;
      // On the elements it drags: they are drawn again as their moves arrive, and it with them.
      const anchored = anchoredCursor(peer);
      let point: Vec2;
      if (anchored) {
        // Just taken onto it: from where it was drawn, catching up as the selection moves.
        if (!onSelection.has(peer.clientId)) {
          const from = glidePosition(glide, now);
          const offset = { x: from.x - anchored.x, y: from.y - anchored.y };
          catchUps.set(peer.clientId, { offset, start: now });
        }
        const catchUp = catchUps.get(peer.clientId);
        const left = catchUp ? 1 - Math.min(1, (now - catchUp.start) / CATCH_UP_MS) : 0;
        if (left > 0) moving = true;
        else catchUps.delete(peer.clientId);
        point = {
          x: anchored.x + (catchUp?.offset.x ?? 0) * left,
          y: anchored.y + (catchUp?.offset.y ?? 0) * left,
        };
        onSelection.set(peer.clientId, point);
      } else {
        if (now < glide.start + glide.duration) moving = true;
        point = glidePosition(glide, now);
      }
      const { x, y } = point;
      context.save();
      context.translate(x, y);
      context.scale(1 / zoom, 1 / zoom);
      cursor.draw(context, peer.user.name.slice(0, 80), color);
      context.restore();
    }
    context.restore();
    // The overlay draws on demand: keep a frame coming while a cursor is on its way.
    if (moving) board.overlay?.request();
  };
  const mount = () => {
    removeLayer?.();
    removeLayer = visible ? board.overlay?.addLayer(draw) : undefined;
    publish();
  };
  const disposers = [
    board.on('pointer', () => (board.pointer ? publishSoon() : publish())),
    board.on('camera', publishSoon),
    board.on('selection', () => (board.isInteracting ? onGesture() : publish())),
    board.on('gesture', onGesture),
    board.on('presence', () => {
      if (board.presence.cursorHidden === cursorHidden) return;
      cursorHidden = board.presence.cursorHidden;
      publish();
    }),
    board.on('mount', mount),
  ];
  awareness.on('change', update);
  update();
  mount();
  return {
    setUser(next: PresenceUser) {
      user = next;
      publish();
    },
    setVisible(next: boolean) {
      if (visible === next) return;
      visible = next;
      removeLayer?.();
      removeLayer = visible ? board.overlay?.addLayer(draw) : undefined;
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    destroy() {
      clearTimeout(timer);
      timer = undefined;
      for (const dispose of disposers) dispose();
      awareness.off('change', update);
      // Remove only our own field, preserving the application's other presence data.
      const state = awareness.getLocalState();
      if (state) {
        const next = { ...state };
        delete next[fieldName];
        awareness.setLocalState(next);
      }
      removeLayer?.();
      if (!board.isDestroyed) {
        board.setLockedElements([]);
        board.setPeers([]);
      }
      listeners.clear();
    },
  };
}
