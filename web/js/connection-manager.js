/**
 * connection-manager.js
 * Coordinates WebRTC mesh connections for OpenStudio
 *
 * Implements "Perfect Negotiation" pattern to prevent race conditions:
 * - Polite peer: Backs off on glare collisions (simultaneous offers)
 * - Impolite peer: Ignores incoming offers if already negotiating
 * - Role determination: peerId < remotePeerId = polite
 *
 * Handles:
 * - Mesh topology coordination (who connects to whom)
 * - Connection retry logic with exponential backoff
 * - Concurrent peer join handling
 * - Connection state tracking
 */

const CONNECT_TIMEOUT_MS = 15000;
const INITIAL_RETRY_DELAY_MS = 2000;
const MAX_RETRY_DELAY_MS = 8000;

export class ConnectionManager extends EventTarget {
  /**
   * @param {string} peerId - Local peer identifier
   * @param {SignalingClient} signalingClient - WebSocket signaling client
   * @param {RTCManager} rtcManager - WebRTC connection manager
   */
  constructor(peerId, signalingClient, rtcManager) {
    super();
    this.peerId = peerId;
    this.signalingClient = signalingClient;
    this.rtcManager = rtcManager;

    // Track connection state per remote peer
    this.connections = new Map(); // remotePeerId -> ConnectionState

    // Set up event listeners
    this.setupSignalingListeners();
    this.setupRTCListeners();

    console.log('[ConnectionManager] Initialized for peer:', this.peerId);
  }

  /**
   * Connection state tracking
   */
  /**
   * @param {string} remotePeerId - Remote peer identifier
   * @returns {{ status: string, retryCount: number, retryTimeout: number|null, isPolite: boolean, makingOffer: boolean, ignoreOffer: boolean }}
   */
  getConnectionState(remotePeerId) {
    return this.connections.get(remotePeerId) || {
      status: 'disconnected', // disconnected | connecting | connected | failed
      retryCount: 0,
      retryTimeout: null,
      isPolite: this.isPolite(remotePeerId),
      makingOffer: false,
      ignoreOffer: false
    };
  }

  /**
   * @param {string} remotePeerId - Remote peer identifier
   * @param {Object} updates - Properties to merge into connection state
   * @returns {{ status: string, retryCount: number, retryTimeout: number|null, isPolite: boolean, makingOffer: boolean, ignoreOffer: boolean }}
   */
  setConnectionState(remotePeerId, updates) {
    const current = this.getConnectionState(remotePeerId);
    const newState = { ...current, ...updates };
    this.connections.set(remotePeerId, newState);

    // A connection can stall without the browser ever calling it failed
    if (updates.status) {
      clearTimeout(newState.watchdog);
      newState.watchdog = updates.status !== 'connecting' ? null : setTimeout(() => {
        this.handleConnectionFailure(remotePeerId);
      }, CONNECT_TIMEOUT_MS);
    }

    // Emit state change event
    this.dispatchEvent(new CustomEvent('connection-state-changed', {
      detail: { remotePeerId, state: newState }
    }));

    return newState;
  }

  /**
   * Determine if this peer should be "polite" in negotiation
   * Polite peer = lower peer ID (alphabetically)
   */
  /**
   * @param {string} remotePeerId
   * @returns {boolean}
   */
  isPolite(remotePeerId) {
    return this.peerId < remotePeerId;
  }

  /**
   * Set up signaling event listeners
   */
  setupSignalingListeners() {
    // When we join a room and receive existing participants
    this.signalingClient.addEventListener('room-joined', async (event) => {
      const { participants } = event.detail;
      console.log(`[ConnectionManager] Room joined, existing participants:`, participants);

      // Wait for local stream to be ready before initiating connections
      await this.waitForLocalStream();

      // Connect to all existing participants
      participants.forEach(participant => {
        // An AI voice has no connection: the station sends us its sentences
        if (participant.peerId !== this.peerId && participant.role !== 'ai') {
          this.initiateConnection(participant.peerId);
        }
      });
    });

    // When a new peer joins the room
    this.signalingClient.addEventListener('peer-joined', (event) => {
      const { peerId: remotePeerId, role } = event.detail;
      if (role === 'ai') return;
      console.log(`[ConnectionManager] Peer joined:`, remotePeerId);

      // Whoever arrives calls everyone already here, so the two sides never
      // call each other at once. We only wait for their offer.
      this.setConnectionState(remotePeerId, { status: 'waiting' });
    });

    // When a peer leaves the room
    this.signalingClient.addEventListener('peer-left', (event) => {
      const { peerId: remotePeerId } = event.detail;
      console.log(`[ConnectionManager] Peer left:`, remotePeerId);
      this.closeConnection(remotePeerId);
    });

    // Everyone here was announced by the station first. An offer from anyone else
    // is a stranger trying to get in, and answering it would let them hear us.
    const isHere = (remotePeerId) => this.connections.has(remotePeerId);

    // Handle incoming offers
    this.signalingClient.addEventListener('offer', async (event) => {
      const { from: remotePeerId, sdp } = event.detail;
      if (!isHere(remotePeerId)) return;
      await this.handleOffer(remotePeerId, sdp);
    });

    // Handle incoming answers
    this.signalingClient.addEventListener('answer', async (event) => {
      const { from: remotePeerId, sdp } = event.detail;
      if (!isHere(remotePeerId)) return;
      await this.handleAnswer(remotePeerId, sdp);
    });

    // Handle incoming ICE candidates
    this.signalingClient.addEventListener('ice-candidate', async (event) => {
      const { from: remotePeerId, candidate } = event.detail;
      if (!isHere(remotePeerId)) return;
      await this.rtcManager.handleIceCandidate(remotePeerId, candidate);
    });
  }

  /**
   * Set up RTC event listeners
   */
  setupRTCListeners() {
    // ICE candidates generated locally
    this.rtcManager.addEventListener('ice-candidate', (event) => {
      const { remotePeerId, candidate } = event.detail;
      this.signalingClient.sendIceCandidate(remotePeerId, candidate);
    });

    // Connection state changes
    this.rtcManager.addEventListener('connection-state', (event) => {
      const { remotePeerId, state } = event.detail;
      console.log(`[ConnectionManager] RTC connection state for ${remotePeerId}: ${state}`);

      if (state === 'connected') {
        this.setConnectionState(remotePeerId, {
          status: 'connected',
          retryCount: 0
        });
      } else if (state === 'failed') {
        this.handleConnectionFailure(remotePeerId);
      } else if (state === 'disconnected') {
        this.setConnectionState(remotePeerId, { status: 'disconnected' });
      }
    });

    // Remote stream received
    this.rtcManager.addEventListener('remote-stream', (event) => {
      // Pass through to app layer
      this.dispatchEvent(new CustomEvent('remote-stream', { detail: event.detail }));
    });

    // Negotiation needed (Perfect Negotiation pattern for renegotiation)
    this.rtcManager.addEventListener('negotiation-needed', async (event) => {
      const { remotePeerId } = event.detail;
      const state = this.getConnectionState(remotePeerId);

      console.log(`[ConnectionManager] Negotiation needed for ${remotePeerId} (makingOffer: ${state.makingOffer}, status: ${state.status})`);

      // Don't handle if we're already making an offer (prevents duplicate offers)
      if (state.makingOffer) {
        console.log(`[ConnectionManager] Ignoring negotiation-needed for ${remotePeerId} - already making offer`);
        return;
      }

      // Set makingOffer flag (Perfect Negotiation pattern)
      this.setConnectionState(remotePeerId, { makingOffer: true });

      try {
        // Create and send offer
        const offer = await this.rtcManager.createOffer(remotePeerId);
        this.signalingClient.sendOffer(remotePeerId, offer);
        console.log(`[ConnectionManager] Negotiation offer sent to ${remotePeerId}`);
      } catch (error) {
        console.error(`[ConnectionManager] Failed to create negotiation offer for ${remotePeerId}:`, error);
      } finally {
        this.setConnectionState(remotePeerId, { makingOffer: false });
      }
    });
  }

  /**
   * Wait for local media stream to be ready
   */
  /**
   * @returns {Promise<void>}
   */
  async waitForLocalStream() {
    const maxWait = 10000; // 10 seconds max
    const startTime = Date.now();

    while (!this.rtcManager.localStream && (Date.now() - startTime) < maxWait) {
      await new Promise(resolve => setTimeout(resolve, 100));
    }

    if (!this.rtcManager.localStream) {
      console.warn('[ConnectionManager] Local stream not ready after 10s, proceeding anyway');
    } else {
      console.log('[ConnectionManager] Local stream ready, proceeding with connections');
    }
  }

  /**
   * Initiate connection to a remote peer
   */
  /**
   * @param {string} remotePeerId - Remote peer to connect to
   * @returns {Promise<void>}
   */
  async initiateConnection(remotePeerId) {
    const state = this.getConnectionState(remotePeerId);

    if (state.status === 'connected' || state.status === 'connecting') {
      console.log(`[ConnectionManager] Already ${state.status} to ${remotePeerId}`);
      return;
    }

    console.log(`[ConnectionManager] Initiating connection to ${remotePeerId}`);
    this.setConnectionState(remotePeerId, {
      status: 'connecting',
      makingOffer: true
    });

    try {
      // Create peer connection
      this.rtcManager.createPeerConnection(remotePeerId, true);

      // Create and send offer
      const offer = await this.rtcManager.createOffer(remotePeerId);
      this.signalingClient.sendOffer(remotePeerId, offer);

      console.log(`[ConnectionManager] Offer sent to ${remotePeerId}`);
      this.setConnectionState(remotePeerId, { makingOffer: false });
    } catch (error) {
      console.error(`[ConnectionManager] Failed to initiate connection to ${remotePeerId}:`, error);
      this.setConnectionState(remotePeerId, {
        status: 'failed',
        makingOffer: false
      });
      this.scheduleRetry(remotePeerId);
    }
  }

  /**
   * Handle incoming offer (Perfect Negotiation pattern)
   */
  /**
   * @param {string} remotePeerId - Peer that sent the offer
   * @param {string|RTCSessionDescriptionInit} sdp - SDP offer
   * @returns {Promise<void>}
   */
  async handleOffer(remotePeerId, sdp) {
    const state = this.getConnectionState(remotePeerId);
    const isPolite = state.isPolite;

    console.log(`[ConnectionManager] Handling offer from ${remotePeerId} (we are ${isPolite ? 'polite' : 'impolite'})`);

    try {
      // Perfect Negotiation: Detect glare collision
      // (No connection yet is not a collision: it is simply the first offer.)
      // (Nor is an offer from a fresh connection, after a reload or a retry.)
      const existing = this.rtcManager.peerConnections.get(remotePeerId);
      const offerCollision = state.makingOffer || (existing && existing.signalingState !== 'stable');

      if (offerCollision) {
        console.log(`[ConnectionManager] Offer collision detected with ${remotePeerId}`);

        if (!isPolite) {
          // Impolite peer ignores incoming offer
          console.log(`[ConnectionManager] We are impolite, ignoring offer from ${remotePeerId}`);
          state.ignoreOffer = true;
          return;
        } else {
          // Polite peer rolls back and accepts incoming offer
          // setRemoteDescription() performs the rollback implicitly.
          console.log(`[ConnectionManager] We are polite, accepting theirs`);
        }
      }

      state.ignoreOffer = false;

      // Handle the offer
      const answer = await this.rtcManager.handleOffer(remotePeerId, sdp);
      this.signalingClient.sendAnswer(remotePeerId, answer);

      console.log(`[ConnectionManager] Answer sent to ${remotePeerId}`);
      this.setConnectionState(remotePeerId, { status: 'connecting' });
    } catch (error) {
      console.error(`[ConnectionManager] Failed to handle offer from ${remotePeerId}:`, error);
      this.setConnectionState(remotePeerId, { status: 'failed' });
      this.scheduleRetry(remotePeerId);
    }
  }

  /**
   * Handle incoming answer
   */
  /**
   * @param {string} remotePeerId - Peer that sent the answer
   * @param {string|RTCSessionDescriptionInit} sdp - SDP answer
   * @returns {Promise<void>}
   */
  async handleAnswer(remotePeerId, sdp) {
    console.log(`[ConnectionManager] Handling answer from ${remotePeerId}`);

    try {
      await this.rtcManager.handleAnswer(remotePeerId, sdp);
      console.log(`[ConnectionManager] Answer processed for ${remotePeerId}`);

      // Clear ignoreOffer flag after successful answer processing
      // (collision resolved, we can accept new offers now)
      this.setConnectionState(remotePeerId, { ignoreOffer: false });
    } catch (error) {
      console.error(`[ConnectionManager] Failed to handle answer from ${remotePeerId}:`, error);
      this.setConnectionState(remotePeerId, { status: 'failed' });
      this.scheduleRetry(remotePeerId);
    }
  }

  /**
   * Handle connection failure
   */
  handleConnectionFailure(remotePeerId) {
    const state = this.getConnectionState(remotePeerId);
    console.error(`[ConnectionManager] Connection failed for ${remotePeerId} (attempt ${state.retryCount + 1})`);

    this.setConnectionState(remotePeerId, {
      status: 'failed',
      retryCount: state.retryCount + 1
    });

    this.scheduleRetry(remotePeerId);
  }

  /**
   * Try again, less and less often, for as long as the other person is here.
   * Only the impolite side calls; the polite side waits for that call.
   */
  scheduleRetry(remotePeerId) {
    const state = this.getConnectionState(remotePeerId);
    clearTimeout(state.retryTimeout);
    if (state.isPolite) return;

    const delay = Math.min(INITIAL_RETRY_DELAY_MS * 2 ** state.retryCount, MAX_RETRY_DELAY_MS);
    const retryTimeout = setTimeout(() => {
      this.rtcManager.closePeerConnection(remotePeerId);
      this.initiateConnection(remotePeerId);
    }, delay);
    this.setConnectionState(remotePeerId, { retryTimeout });
  }

  /**
   * Close connection to a remote peer
   */
  /**
   * @param {string} remotePeerId - Remote peer to disconnect from
   */
  closeConnection(remotePeerId) {
    const state = this.getConnectionState(remotePeerId);

    clearTimeout(state.retryTimeout);
    clearTimeout(state.watchdog);

    // Close RTC connection
    this.rtcManager.closePeerConnection(remotePeerId);

    // Remove state
    this.connections.delete(remotePeerId);

    console.log(`[ConnectionManager] Connection to ${remotePeerId} closed`);
  }

  /**
   * Close all connections
   */
  closeAll() {
    console.log('[ConnectionManager] Closing all connections');

    // Clear all retry timeouts
    for (const state of this.connections.values()) {
      clearTimeout(state.retryTimeout);
      clearTimeout(state.watchdog);
    }

    // Clear state
    this.connections.clear();

    // Close all RTC connections
    this.rtcManager.closeAll();
  }

  /**
   * Get info about all connections (for debugging)
   */
  /**
   * @returns {{ peerId: string, connectionCount: number, connections: Array<{ remotePeerId: string, status: string, isPolite: boolean, retryCount: number }> }}
   */
  getConnectionsInfo() {
    const info = {
      peerId: this.peerId,
      connectionCount: this.connections.size,
      connections: []
    };

    for (const [remotePeerId, state] of this.connections) {
      info.connections.push({
        remotePeerId,
        status: state.status,
        isPolite: state.isPolite,
        retryCount: state.retryCount
      });
    }

    return info;
  }
}
