import type { Box, Vec2 } from '@apeiro/core';
import type { BoardPeer, PeerState } from './editor-groups';

/** Same point, or both missing. */
export const samePoint = (first: Vec2 | null, second: Vec2 | null): boolean =>
  first === second || (!!first && !!second && first.x === second.x && first.y === second.y);

/** Same box, or both missing. */
export const sameBox = (first: Box | null, second: Box | null): boolean =>
  first === second ||
  (!!first &&
    !!second &&
    first.minX === second.minX &&
    first.minY === second.minY &&
    first.maxX === second.maxX &&
    first.maxY === second.maxY);

/** The participant's name, color, id or selection differ from how `listed` shows them. */
export function peerChanged(listed: BoardPeer, state: PeerState): boolean {
  const { user, selection } = listed;
  return (
    user.name !== state.user.name ||
    user.color !== state.user.color ||
    user.id !== state.user.id ||
    selection.length !== state.selection.length ||
    selection.some((id, index) => id !== state.selection[index])
  );
}

/** The participant's pointer or view moved since `before` (or they just appeared). */
export const peerMoved = (before: PeerState | undefined, state: PeerState): boolean =>
  !before || !samePoint(before.cursor, state.cursor) || !sameBox(before.view, state.view);

/** What `PresenceTracker` needs from its editor. */
export interface PresenceHost {
  emit(event: 'presence' | 'peerMotion' | 'follow'): void;
  /** Shows a followed participant's view: when following starts, the view moves or resizes. */
  showView(view: Box): void;
  /** Following ended: a glide to the followed view stops where it is. */
  stopFollowing(): void;
}

/**
 * The other participants of a shared board as collaboration reports them, and the one whose
 * view this user follows (`presence` of `BoardEditor`).
 */
export class PresenceTracker {
  /** Replaced only when someone joins, leaves, renames or selects. */
  peers: readonly BoardPeer[] = Object.freeze([]);
  /** Client id of the participant whose view this one follows. */
  following: number | null = null;
  /** This user's pointer is not shown to the others. */
  cursorHidden = false;
  /** By client id. */
  private states = new Map<number, PeerState>();

  constructor(private readonly host: PresenceHost) {}

  cursorOf(clientId: number): Vec2 | null {
    return this.states.get(clientId)?.cursor ?? null;
  }

  viewOf(clientId: number): Box | null {
    return this.states.get(clientId)?.view ?? null;
  }

  /**
   * All the other participants (an empty list when collaboration disconnects). Fires
   * `presence` when someone joined, left, renamed or selected, and `peerMotion` when a
   * pointer or a view moved.
   */
  update(peers: Iterable<PeerState>): void {
    const states = new Map<number, PeerState>();
    for (const peer of peers) states.set(peer.clientId, peer);
    const previous = this.states;
    this.states = states;
    const listed = new Map(this.peers.map((peer) => [peer.clientId, peer]));
    let changed = states.size !== this.peers.length;
    let moved = states.size !== previous.size;
    const list: BoardPeer[] = [];
    for (const state of states.values()) {
      const before = listed.get(state.clientId);
      const peer =
        before && !peerChanged(before, state)
          ? before
          : Object.freeze({
              clientId: state.clientId,
              user: Object.freeze({ ...state.user }),
              selection: Object.freeze([...state.selection]),
            });
      if (peer !== this.peers[list.length]) changed = true;
      list.push(peer);
      if (peerMoved(previous.get(state.clientId), state)) moved = true;
    }
    if (changed) this.peers = Object.freeze(list);
    const followed = this.following;
    if (followed !== null && !states.has(followed)) this.endFollowing();
    if (changed) this.host.emit('presence');
    if (!moved) return;
    this.host.emit('peerMotion');
    if (
      followed !== null &&
      this.following === followed &&
      !sameBox(previous.get(followed)?.view ?? null, states.get(followed)?.view ?? null)
    )
      this.showFollowedView();
  }

  /** Follows the view of a participant who is here; null stops following. */
  follow(clientId: number | null): void {
    if (clientId === this.following) return;
    if (clientId === null) {
      this.endFollowing();
      return;
    }
    if (!this.states.has(clientId)) return;
    this.following = clientId;
    this.host.emit('follow');
    this.showFollowedView();
  }

  endFollowing(): void {
    if (this.following === null) return;
    this.following = null;
    this.host.stopFollowing();
    this.host.emit('follow');
  }

  showFollowedView(): void {
    const view = this.following === null ? null : this.viewOf(this.following);
    if (view) this.host.showView(view);
  }

  setCursorHidden(hidden: boolean): void {
    if (hidden === this.cursorHidden) return;
    this.cursorHidden = hidden;
    this.host.emit('presence');
  }
}
