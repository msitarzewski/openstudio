/**
 * rtc-manager.js
 * WebRTC connection manager for OpenStudio
 *
 * Handles:
 * - RTCPeerConnection lifecycle
 * - Local media stream (getUserMedia)
 * - Remote media stream playback
 * - SDP offer/answer creation
 * - ICE candidate generation
 */

const API_STATION_URL = `${location.origin}/api/station`;

export class RTCManager extends EventTarget {
  /**
   * @param {string} peerId - Local peer identifier
   */
  constructor(peerId) {
    super();
    this.peerId = peerId;
    this.peerConnections = new Map(); // remotePeerId -> RTCPeerConnection
    this.earlyCandidates = new WeakMap(); // RTCPeerConnection -> candidates
    this.localStream = null;
    this.iceServers = null;
  }

  /**
   * Set ICE servers from signaling response (room-created/room-joined)
   * @param {object} iceConfig - ICE config with stun[] and turn[] arrays
   */
  setIceServers(iceConfig) {
    this.iceServers = [];

    if (iceConfig && iceConfig.stun) {
      iceConfig.stun.forEach(url => {
        this.iceServers.push({ urls: url });
      });
    }

    if (iceConfig && iceConfig.turn) {
      iceConfig.turn.forEach(server => {
        this.iceServers.push({
          urls: server.urls || server.url,
          username: server.username,
          credential: server.credential
        });
      });
    }

    console.log('[RTC] ICE servers configured from signaling:', this.iceServers);
    this.dispatchEvent(new Event('initialized'));
  }

  /**
   * Fetch ICE server configuration from station API (fallback).
   * Prefer setIceServers() from the signaling flow which includes TURN credentials.
   * @returns {Promise<boolean>} True if initialization succeeded
   */
  async initialize() {
    // If ICE servers were already set via signaling, skip the fetch
    if (this.iceServers && this.iceServers.length > 0) {
      console.log('[RTC] ICE servers already configured, skipping API fetch');
      return true;
    }

    try {
      console.log('[RTC] Fetching ICE servers from station API...');
      const response = await fetch(API_STATION_URL);

      if (!response.ok) {
        throw new Error(`API request failed: ${response.status} ${response.statusText}`);
      }

      const config = await response.json();
      console.log('[RTC] Station config:', config);

      // Extract ICE servers from config (public STUN only — TURN requires auth)
      this.iceServers = [];

      if (config.ice && config.ice.stun) {
        config.ice.stun.forEach(url => {
          this.iceServers.push({ urls: url });
        });
      }

      if (config.ice && config.ice.turn) {
        config.ice.turn.forEach(server => {
          this.iceServers.push({
            urls: server.urls || server.url,
            username: server.username,
            credential: server.credential
          });
        });
      }

      console.log('[RTC] ICE servers configured:', this.iceServers);
      this.dispatchEvent(new Event('initialized'));
      return true;
    } catch (error) {
      console.error('[RTC] Failed to fetch station config:', error);
      this.dispatchEvent(new CustomEvent('error', {
        detail: { message: 'Failed to load ICE server configuration' }
      }));
      return false;
    }
  }

  /**
   * Get local media stream (microphone audio)
   */
  /**
   * Request microphone access and store the local MediaStream.
   * @param {string} [deviceId] - Optional deviceId to select specific input device
   * @returns {Promise<MediaStream>} The local audio stream
   * @throws {Error} If microphone access is denied or unavailable
   */
  async getLocalStream(deviceId = null) {
    if (this.localStream) {
      console.log('[RTC] Local stream already exists, replacing with new device');
      this.localStream.getTracks().forEach(track => track.stop());
      this.localStream = null;
    }

    try {
      const audioConstraints = {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true
      };
      if (deviceId) {
        audioConstraints.deviceId = { exact: deviceId };
        console.log(`[RTC] Requesting microphone access (device: ${deviceId})...`);
      } else {
        console.log('[RTC] Requesting microphone access (default device)...');
      }

      this.localStream = await navigator.mediaDevices.getUserMedia({
        audio: audioConstraints,
        video: false
      });

      console.log('[RTC] Microphone access granted');
      this.dispatchEvent(new CustomEvent('local-stream', { detail: { stream: this.localStream } }));
      return this.localStream;
    } catch (error) {
      console.error('[RTC] Failed to get user media:', error);

      let message = 'Failed to access microphone';
      if (error.name === 'NotAllowedError' || error.name === 'PermissionDeniedError') {
        message = 'Microphone access denied. Please grant permission and try again.';
      } else if (error.name === 'NotFoundError' || error.name === 'DevicesNotFoundError') {
        message = 'No microphone found. Please connect a microphone and try again.';
      }

      this.dispatchEvent(new CustomEvent('error', { detail: { message } }));
      throw error;
    }
  }

  /**
   * Create RTCPeerConnection for a remote peer
   */
  /**
   * @param {string} remotePeerId - Remote peer identifier
   * @param {boolean} [isInitiator=false] - Whether this peer initiates the connection
   * @returns {RTCPeerConnection}
   */
  createPeerConnection(remotePeerId, isInitiator = false) {
    if (this.peerConnections.has(remotePeerId)) {
      console.log(`[RTC] Peer connection for ${remotePeerId} already exists`);
      return this.peerConnections.get(remotePeerId);
    }

    console.log(`[RTC] Creating peer connection for ${remotePeerId} (initiator: ${isInitiator})`);

    const pc = new RTCPeerConnection({
      iceServers: this.iceServers || []
    });

    // Add local stream tracks to peer connection
    if (this.localStream) {
      this.localStream.getTracks().forEach(track => {
        pc.addTrack(track, this.localStream);
        console.log(`[RTC] Added local ${track.kind} track to peer connection`);
      });
    }

    // Handle ICE candidates
    pc.addEventListener('icecandidate', (event) => {
      if (event.candidate) {
        console.log(`[RTC] ICE candidate generated for ${remotePeerId}`);
        this.dispatchEvent(new CustomEvent('ice-candidate', {
          detail: {
            remotePeerId,
            candidate: event.candidate
          }
        }));
      } else {
        console.log(`[RTC] ICE gathering complete for ${remotePeerId}`);
      }
    });

    // Handle connection state changes
    pc.addEventListener('connectionstatechange', () => {
      console.log(`[RTC] Connection state for ${remotePeerId}: ${pc.connectionState}`);
      this.dispatchEvent(new CustomEvent('connection-state', {
        detail: {
          remotePeerId,
          state: pc.connectionState
        }
      }));

      if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
        this.closePeerConnection(remotePeerId);
      }
    });

    // Handle ICE connection state changes
    pc.addEventListener('iceconnectionstatechange', () => {
      console.log(`[RTC] ICE connection state for ${remotePeerId}: ${pc.iceConnectionState}`);
    });

    // Handle remote tracks
    pc.addEventListener('track', (event) => {
      console.log(`[RTC] Remote ${event.track.kind} track received from ${remotePeerId}`);

      if (event.streams && event.streams[0]) {
        // Emit event for audio graph to handle routing
        this.dispatchEvent(new CustomEvent('remote-stream', {
          detail: {
            remotePeerId,
            stream: event.streams[0]
          }
        }));
      }
    });

    // Handle negotiation needed (Perfect Negotiation pattern)
    // This event fires when tracks are added/removed and renegotiation is needed
    // The event only fires when signalingState is "stable", preventing race conditions
    pc.addEventListener('negotiationneeded', async () => {
      console.log(`[RTC] Negotiation needed for ${remotePeerId}`);

      this.dispatchEvent(new CustomEvent('negotiation-needed', {
        detail: {
          remotePeerId
        }
      }));
    });

    this.peerConnections.set(remotePeerId, pc);
    return pc;
  }

  /**
   * Create SDP offer (Perfect Negotiation pattern)
   * Uses setLocalDescription() without arguments which automatically creates the right offer
   */
  /**
   * @param {string} remotePeerId
   * @returns {Promise<RTCSessionDescription>}
   */
  async createOffer(remotePeerId) {
    const pc = this.peerConnections.get(remotePeerId);
    if (!pc) {
      throw new Error(`No peer connection found for ${remotePeerId}`);
    }

    console.log(`[RTC] Creating offer for ${remotePeerId}`);

    // Perfect Negotiation: setLocalDescription() without arguments
    // automatically creates and sets the appropriate description
    await pc.setLocalDescription();
    console.log(`[RTC] Local description set (offer) for ${remotePeerId}`);

    return pc.localDescription;
  }

  /**
   * Create SDP answer
   */
  /**
   * @param {string} remotePeerId
   * @returns {Promise<RTCSessionDescriptionInit>}
   */
  async createAnswer(remotePeerId) {
    const pc = this.peerConnections.get(remotePeerId);
    if (!pc) {
      throw new Error(`No peer connection found for ${remotePeerId}`);
    }

    console.log(`[RTC] Creating answer for ${remotePeerId}`);
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    console.log(`[RTC] Local description set (answer) for ${remotePeerId}`);

    return answer;
  }

  /**
   * Handle remote SDP offer
   */
  /**
   * @param {string} remotePeerId
   * @param {string|RTCSessionDescriptionInit} offer - SDP offer (string or object)
   * @returns {Promise<RTCSessionDescriptionInit>} SDP answer
   */
  async handleOffer(remotePeerId, offer) {
    console.log(`[RTC] Handling offer from ${remotePeerId}`);

    // Handle both string SDP and RTCSessionDescriptionInit object
    const sdpInit = typeof offer === 'string'
      ? { type: 'offer', sdp: offer }
      : offer;

    // The other side reloaded or started over: our half of the old call is dead.
    const known = this.peerConnections.get(remotePeerId)?.remoteDescription;
    if (known && sessionId(known.sdp) !== sessionId(sdpInit.sdp)) {
      this.closePeerConnection(remotePeerId);
    }

    const pc = this.createPeerConnection(remotePeerId, false);
    await pc.setRemoteDescription(new RTCSessionDescription(sdpInit));
    await this.addEarlyCandidates(remotePeerId, pc);
    console.log(`[RTC] Remote description set (offer) from ${remotePeerId}`);

    const answer = await this.createAnswer(remotePeerId);
    return answer;
  }

  /**
   * Handle remote SDP answer
   */
  /**
   * @param {string} remotePeerId
   * @param {string|RTCSessionDescriptionInit} answer - SDP answer (string or object)
   * @returns {Promise<void>}
   */
  async handleAnswer(remotePeerId, answer) {
    console.log(`[RTC] Handling answer from ${remotePeerId}`);

    const pc = this.peerConnections.get(remotePeerId);
    if (!pc) {
      throw new Error(`No peer connection found for ${remotePeerId}`);
    }

    // Handle both string SDP and RTCSessionDescriptionInit object
    const sdpInit = typeof answer === 'string'
      ? { type: 'answer', sdp: answer }
      : answer;

    await pc.setRemoteDescription(new RTCSessionDescription(sdpInit));
    await this.addEarlyCandidates(remotePeerId, pc);
    console.log(`[RTC] Remote description set (answer) from ${remotePeerId}`);
  }

  /**
   * Handle remote ICE candidate
   */
  /**
   * @param {string} remotePeerId
   * @param {RTCIceCandidateInit} candidate
   * @returns {Promise<void>}
   */
  async handleIceCandidate(remotePeerId, candidate) {
    const pc = this.peerConnections.get(remotePeerId);
    if (!pc) {
      console.warn(`[RTC] No peer connection found for ${remotePeerId}, ignoring ICE candidate`);
      return;
    }

    // Candidates often overtake the offer or answer they belong to
    if (!pc.remoteDescription) {
      if (!this.earlyCandidates.has(pc)) this.earlyCandidates.set(pc, []);
      this.earlyCandidates.get(pc).push(candidate);
      return;
    }

    try {
      await pc.addIceCandidate(new RTCIceCandidate(candidate));
      console.log(`[RTC] ICE candidate added for ${remotePeerId}`);
    } catch (error) {
      console.error(`[RTC] Failed to add ICE candidate for ${remotePeerId}:`, error);
    }
  }

  /** Add the candidates that arrived before the remote description did. */
  async addEarlyCandidates(remotePeerId, pc) {
    const early = this.earlyCandidates.get(pc) || [];
    this.earlyCandidates.delete(pc);
    for (const candidate of early) await this.handleIceCandidate(remotePeerId, candidate);
  }

  /**
   * Close peer connection
   */
  /**
   * @param {string} remotePeerId
   */
  closePeerConnection(remotePeerId) {
    const pc = this.peerConnections.get(remotePeerId);
    if (pc) {
      pc.close();
      this.peerConnections.delete(remotePeerId);
      console.log(`[RTC] Closed peer connection for ${remotePeerId}`);
    }
  }

  /**
   * Close all peer connections. The local stream belongs to whoever set it.
   */
  closeAll() {
    // Close all peer connections
    for (const remotePeerId of this.peerConnections.keys()) {
      this.closePeerConnection(remotePeerId);
    }

    console.log('[RTC] All connections closed');
  }
}

/** The id a browser gives one RTCPeerConnection, from the SDP origin line. */
function sessionId(sdp) {
  return sdp.match(/^o=\S+ (\S+)/m)?.[1];
}
