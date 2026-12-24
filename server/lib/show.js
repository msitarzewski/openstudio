/**
 * Running a show: the green room, the shared mix, going on air, and the crew.
 *
 * websocket-server.js owns sockets, registration and WebRTC signaling. This
 * module owns everything a host does. Each handler gets (ws, message, peerId).
 */

import * as logger from './logger.js';
import { generateCrewToken, revokeAccess } from './auth.js';

const MAX_NAME_LENGTH = 40;
const LISTENER_UPDATE_MS = 500;

/** Make a person's name safe to store and pass on. */
export function cleanName(value, length = MAX_NAME_LENGTH) {
  if (typeof value !== 'string') return '';
  const text = value
    .slice(0, 500)
    .replace(/[\p{Cc}\p{Zl}\p{Zp}\u200B\u200E\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
  return [...text].slice(0, length).join('');
}

const send = (ws, message) => {
  if (ws.readyState === 1) ws.send(JSON.stringify(message));
};
const fail = (ws, code, message) => send(ws, { type: 'error', code, message });

/**
 * @param {object} deps
 * @param {import('./room-manager.js').RoomManager} deps.roomManager
 * @param {import('./live-relay.js').LiveRelay} deps.relay - built-in listener stream
 * @param {import('./icecast-proxy.js').IcecastProxy|null} deps.icecast - optional second output
 * @param {object} deps.studioApi - from studio-api.js
 * @param {object} deps.tableVoice - from table-voice.js
 * @param {import('./producer.js').Producer} deps.producer - takes notes while a show is on air
 * @param {object} deps.questions - from questions.js
 * @param {() => object|null} deps.station - from station.js, once the server has made it
 * @param {(room: object, peerId: string, connection: object, role: string, name: string) => void} deps.admit
 *   Puts a waiting guest into the room and tells everyone.
 * @param {(peerId: string) => void} deps.dropPeer - Removes a participant and tells everyone.
 */
export function createShow({ roomManager, relay, icecast, studioApi, tableVoice, producer, questions, station, admit, dropPeer }) {
  const listenerTimers = new Map(); // roomId -> timeout

  /** What everyone should currently believe about the broadcast. */
  function onAirMessage(roomId) {
    const info = relay.info(roomId);
    if (!info) return { type: 'on-air', status: 'off', since: null, listeners: null };
    return {
      type: 'on-air',
      status: info.live ? 'live' : 'starting',
      since: info.live ? info.since : null,
      listeners: info.listeners
    };
  }

  relay.on('listeners', ({ roomId }) => {
    if (listenerTimers.has(roomId)) return;
    listenerTimers.set(roomId, setTimeout(() => {
      listenerTimers.delete(roomId);
      const room = roomManager.getRoom(roomId);
      if (room) room.broadcast(onAirMessage(roomId));
    }, LISTENER_UPDATE_MS));
  });

  /** Find the sender's room and check that they run the show. */
  function producerRoom(ws, peerId) {
    const room = peerId && roomManager.getRoomForPeer(peerId);
    if (!room) {
      fail(ws, 'not-in-room', 'You are not in a studio.');
      return null;
    }
    const role = room.getRole(peerId);
    if (role !== 'host' && role !== 'ops') {
      fail(ws, 'not-allowed', 'Only the host can do that.');
      return null;
    }
    return room;
  }

  function stopBroadcast(room) {
    if (!room.broadcaster) return;
    if (icecast) icecast.stopStream(room.broadcaster);
    room.broadcaster = null;
    room.wasLive = false;
    relay.stop(room.roomId);
    producer.stop(room.roomId);
    room.broadcast(onAirMessage(room.roomId));
  }

  const handlers = {
    'admit-guest'(ws, { peerId: guestId }, peerId) {
      const room = producerRoom(ws, peerId);
      const guest = room?.waiting.get(guestId);
      if (!guest) return;
      room.waiting.delete(guestId);
      room.sendToProducers({ type: 'guest-gone', peerId: guestId });
      // Letting in someone who has just gone would leave a silent person nobody can reach
      if (guest.connection.readyState === 1) admit(room, guestId, guest.connection, 'guest', guest.name);
    },

    'decline-guest'(ws, { peerId: guestId }, peerId) {
      const room = producerRoom(ws, peerId);
      const guest = room?.waiting.get(guestId);
      if (!guest) return;
      room.waiting.delete(guestId);
      send(guest.connection, { type: 'declined' });
      room.sendToProducers({ type: 'guest-gone', peerId: guestId });
    },

    'remove-person'(ws, { peerId: targetId }, peerId) {
      const room = producerRoom(ws, peerId);
      const target = room?.getParticipant(targetId);
      if (!target || targetId === peerId) return;
      if (target.role === 'host') {
        fail(ws, 'not-allowed', 'The host cannot be removed.');
        return;
      }
      if (target.role === 'ai') {
        tableVoice.unseat(room);
        return;
      }
      room.removed.add(targetId);
      revokeAccess(room.roomId, targetId, target.role);
      send(target.connection, { type: 'removed' });
      dropPeer(targetId);
    },

    'set-gain'(ws, { peerId: targetId, gain }, peerId) {
      const room = producerRoom(ws, peerId);
      const target = room?.getParticipant(targetId);
      if (!target || typeof gain !== 'number' || !Number.isFinite(gain)) return;
      target.gain = Math.round(Math.max(0, Math.min(200, gain)));
      room.broadcast({ type: 'mix', peerId: targetId, gain: target.gain, from: peerId });
    },

    async 'start-stream'(ws, { mimeType }, peerId) {
      const room = producerRoom(ws, peerId);
      if (!room) return;
      if (typeof mimeType !== 'string' || !/^audio\/(webm|mp4)(;\s*codecs="?[\w.]+"?)?$/.test(mimeType)) {
        fail(ws, 'bad-format', 'This browser cannot broadcast. Try Chrome, Edge, Firefox or Safari.');
        return;
      }
      if (room.broadcaster && room.broadcaster !== peerId && icecast) icecast.stopStream(room.broadcaster);
      room.broadcaster = peerId;
      room.wasLive = false;
      relay.start(room.roomId, { mimeType });
      producer.start(room.roomId);
      room.broadcast(onAirMessage(room.roomId));

      // Icecast is an extra output. Trouble there must not take the show off air.
      // It speaks for the station, so only the show on the station's own address goes there.
      if (icecast && station()?.isOnStation(room.roomId)) {
        await icecast.startStream(peerId, {
          send(text) {
            const reply = JSON.parse(text);
            if (reply.type === 'stream-error') {
              logger.warn('Icecast output failed; the built-in stream is unaffected:', reply.message);
              send(ws, { type: 'icecast-error', message: reply.message });
            }
          }
        });
      }
    },

    'stream-chunk'(ws, { chunk }, peerId) {
      const room = peerId && roomManager.getRoomForPeer(peerId);
      if (!room || room.broadcaster !== peerId || typeof chunk !== 'string') return;
      const bytes = Buffer.from(chunk, 'base64');
      relay.push(room.roomId, bytes);
      if (icecast?.activeConnections.has(peerId)) icecast.handleChunk(peerId, bytes);
      if (!room.wasLive && relay.info(room.roomId)?.live) {
        room.wasLive = true;
        room.broadcast(onAirMessage(room.roomId));
      }
    },

    'stop-stream'(ws, message, peerId) {
      const room = producerRoom(ws, peerId);
      if (room) stopBroadcast(room);
    },

    'end-show'(ws, message, peerId) {
      const room = producerRoom(ws, peerId);
      if (!room) return;
      stopBroadcast(room);
      room.broadcast({ type: 'show-ended' }, peerId);
      for (const guest of room.waiting.values()) send(guest.connection, { type: 'show-ended' });
      room.waiting.clear();
      roomManager.deleteRoom(room.roomId);
    },

    'crew-snapshot'(ws, { snapshot }, peerId) {
      const room = peerId && roomManager.getRoomForPeer(peerId);
      if (!room || room.getReporter() !== peerId) return;
      if (snapshot && typeof snapshot === 'object') studioApi.publish(room.roomId, snapshot);
    },

    /** A producer acted on an agent's suggestion, or waved it away. */
    'crew-cue-result'(ws, { id, result }, peerId) {
      const room = producerRoom(ws, peerId);
      if (room) studioApi.cueResult(room.roomId, { id, result });
    },

    /** A thread or question in the notes was dealt with, or is not wanted. */
    'producer-done'(ws, { id }, peerId) {
      const room = producerRoom(ws, peerId);
      if (room) producer.done(room.roomId, id);
    },

    /** A listener's question was answered, or is not wanted. */
    'question-done'(ws, { id }, peerId) {
      const room = producerRoom(ws, peerId);
      if (!room) return;
      questions.done(room.roomId, id);
      room.sendToProducers({ type: 'questions', questions: questions.waiting(room.roomId) });
    },

    /** Put this show on the station's own address, where the regular audience is. */
    'claim-station'(ws, { title, stationKey }, peerId) {
      const room = producerRoom(ws, peerId);
      if (!room) return;
      try {
        station().claim(room.roomId, title, typeof stationKey === 'string' ? stationKey : '', ws._ip);
      } catch (error) {
        fail(ws, 'station', error.message);
        return;
      }
      room.sendToProducers({ type: 'station-claimed' });
      producer.refresh();
    },

    /** An AI voice sits down. One per room, always marked as what it is. */
    async 'seat-voice'(ws, message, peerId) {
      const room = producerRoom(ws, peerId);
      const problem = room && await tableVoice.seat(room, message, ws._ip);
      if (problem) fail(ws, 'voice', problem);
    },

    'unseat-voice'(ws, message, peerId) {
      const room = producerRoom(ws, peerId);
      if (room) tableVoice.unseat(room);
    },

    'ask-voice'(ws, { text }, peerId) {
      const room = producerRoom(ws, peerId);
      const problem = room && tableVoice.ask(room, { asked: room.getParticipant(peerId).name || null, text });
      if (problem) fail(ws, 'voice', problem);
    },

    'hush-voice'(ws, message, peerId) {
      const room = producerRoom(ws, peerId);
      if (room) tableVoice.hush(room);
    },

    'request-crew-token'(ws, message, peerId) {
      const room = producerRoom(ws, peerId);
      if (room) send(ws, { type: 'crew-token', roomId: room.roomId, crewToken: generateCrewToken(room.roomId, peerId) });
    }
  };

  return {
    handlers,
    onAirMessage,
    stopBroadcast,

    /** The person sending the broadcast has gone for good. */
    broadcasterLeft(room, peerId) {
      if (room.broadcaster === peerId) stopBroadcast(room);
    },

    roomClosed(roomId) {
      clearTimeout(listenerTimers.get(roomId));
      listenerTimers.delete(roomId);
      relay.stop(roomId);
      studioApi.closeRoom(roomId);
      tableVoice.roomClosed(roomId);
      producer.stop(roomId);
      questions.endRoom(roomId);
      station()?.release(roomId);
    }
  };
}
