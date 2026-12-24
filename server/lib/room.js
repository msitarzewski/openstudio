/**
 * Room class - Manages participants in a session
 */

import * as logger from './logger.js';
import { deliver } from './signaling-protocol.js';

function newParticipant(role, connection, name = '') {
  return { role, connection, name, mutedBySelf: false, mutedByHost: false, gain: 100 };
}

/** Two switches: the host's and your own. Sound needs both to be on. */
export function muteState({ mutedBySelf, mutedByHost }) {
  return { muted: mutedBySelf || mutedByHost, mutedBy: mutedByHost ? 'producer' : mutedBySelf ? 'self' : null };
}

export class Room {
  /**
   * Create a new room
   * @param {string} roomId - Unique room identifier
   * @param {string} creatorId - Peer ID of the room creator
   * @param {import('ws').WebSocket} creatorConnection - Creator's WebSocket connection
   * @param {string} creatorRole - Creator's role: 'host', 'ops', or 'guest' (default: 'host')
   * @param {{ name?: string, greenRoom?: boolean }} [options]
   */
  constructor(roomId, creatorId, creatorConnection, creatorRole = 'host', options = {}) {
    this.roomId = roomId;
    this.hostId = creatorId; // Keep for backward compatibility (first creator is considered "host")

    // Guests wait to be let in when this is on
    this.greenRoom = options.greenRoom === true;
    this.waiting = new Map(); // peerId -> { name, connection, since }
    this.removed = new Set(); // peerIds the host has removed; they cannot rejoin
    this.broadcaster = null; // peerId sending the on-air mix
    this.wasLive = false;
    this.recording = null; // { by: peerId, since } while the show is being recorded

    // peerId -> { role, connection, name, mutedBySelf, mutedByHost, gain }
    // An AI voice (role 'ai') has no connection: null.
    // The server holds the mix, so everyone (and anyone who arrives late)
    // works from the same faders and mutes.
    this.participants = new Map();
    this.participants.set(creatorId, newParticipant(creatorRole, creatorConnection, options.name));

    logger.info(`Room created: ${roomId} with creator: ${creatorId} (${creatorRole})`);
  }

  /**
   * Add a participant to the room
   * @param {string} peerId - Peer ID
   * @param {import('ws').WebSocket|null} connection - WebSocket connection, null for an AI voice
   * @param {string} role - Participant role: 'host', 'ops', 'guest' or 'ai' (default: 'guest')
   * @returns {{success: boolean, error?: string}}
   */
  addParticipant(peerId, connection, role = 'guest', name = '') {
    if (this.participants.has(peerId)) {
      logger.warn(`Peer ${peerId} already in room ${this.roomId}`);
      return {
        success: false,
        error: `Peer "${peerId}" is already in this room`
      };
    }

    this.participants.set(peerId, newParticipant(role, connection, name));
    logger.info(`Peer ${peerId} joined room ${this.roomId} as ${role} (total: ${this.participants.size})`);

    return { success: true };
  }

  /**
   * Remove a participant from the room
   * @param {string} peerId - Peer ID to remove
   * @returns {boolean} True if participant was removed
   */
  removeParticipant(peerId) {
    const removed = this.participants.delete(peerId);
    if (removed) {
      logger.info(`Peer ${peerId} left room ${this.roomId} (remaining: ${this.participants.size})`);
    }
    return removed;
  }

  /**
   * Get all participants in the room
   * @returns {Array<{peerId: string, role: string, name: string, muted: boolean, mutedBy: string|null, gain: number}>}
   */
  getParticipants() {
    return Array.from(this.participants.entries()).map(([peerId, data]) => ({
      peerId,
      role: data.role,
      name: data.name,
      ...muteState(data),
      gain: data.gain
    }));
  }

  /** People who run the show. */
  getProducers() {
    return [...this.participants.values()].filter(p => p.role === 'host' || p.role === 'ops');
  }

  /**
   * Whose browser tells who is speaking: the host's, which holds the on-air mix.
   * When the host has left, that of the co-host who broadcasts, or came first.
   * @returns {string|undefined} their peerId
   */
  getReporter() {
    const here = [...this.participants].filter(([, { connection }]) => connection?.readyState === 1);
    const [host] = here.filter(([, { role }]) => role === 'host');
    const cohosts = here.filter(([, { role }]) => role === 'ops');
    return (host ?? cohosts.find(([peerId]) => peerId === this.broadcaster) ?? cohosts[0])?.[0];
  }

  getWaiting() {
    return [...this.waiting].map(([peerId, { name, since }]) => ({ peerId, name, since }));
  }

  /** Send a message to the host and co-hosts only. */
  sendToProducers(message) {
    const text = JSON.stringify(message);
    for (const { connection } of this.getProducers()) {
      if (connection.readyState === 1) deliver(connection, text);
    }
  }

  /**
   * Get role for a specific peer
   * @param {string} peerId - Peer ID
   * @returns {string|undefined} Role or undefined if peer not in room
   */
  getRole(peerId) {
    const participant = this.participants.get(peerId);
    return participant ? participant.role : undefined;
  }

  /**
   * Check if a peer is in the room
   * @param {string} peerId - Peer ID to check
   * @returns {boolean}
   */
  hasParticipant(peerId) {
    return this.participants.has(peerId);
  }

  /**
   * Get participant count
   * @returns {number}
   */
  getParticipantCount() {
    return this.participants.size;
  }

  /**
   * Get participant data
   * @param {string} peerId - Peer ID
   * @returns {{role: string, connection: import('ws').WebSocket}|undefined}
   */
  getParticipant(peerId) {
    return this.participants.get(peerId);
  }

  /**
   * Broadcast a message to all participants in the room
   * @param {object} message - Message to broadcast
   * @param {string|null} excludePeerId - Optional peer ID to exclude from broadcast
   * @returns {number} Number of participants who received the message
   */
  broadcast(message, excludePeerId = null) {
    let sentCount = 0;
    const messageStr = JSON.stringify(message);

    for (const [peerId, data] of this.participants.entries()) {
      // Skip excluded peer, and an AI voice, which has no browser
      if (peerId === excludePeerId || !data.connection) {
        continue;
      }

      // Check connection state
      if (data.connection.readyState !== 1) { // WebSocket.OPEN = 1
        logger.warn(`Cannot broadcast to ${peerId}: connection not open`);
        continue;
      }

      try {
        if (deliver(data.connection, messageStr)) sentCount++;
      } catch (error) {
        logger.error(`Failed to broadcast to ${peerId}:`, error.message);
      }
    }

    logger.info(`Broadcast ${message.type} in room ${this.roomId} to ${sentCount} participants`);
    return sentCount;
  }

  /**
   * Check if room is empty. An AI voice does not keep a room open by itself.
   * @returns {boolean}
   */
  isEmpty() {
    return [...this.participants.values()].every(({ role }) => role === 'ai');
  }
}

export default Room;
