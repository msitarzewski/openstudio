/**
 * Test script for room management system
 *
 * Tests:
 * 1. Create room - verify room ID returned
 * 2. Join room - verify participant list and peer-joined broadcast
 * 3. Multiple participants join - verify all get notifications
 * 4. Participant disconnects - verify peer-left broadcast
 * 5. Last participant leaves - verify room deleted
 * 6. Join non-existent room - verify error
 * 7. Duplicate room creation - verify each gets unique ID
 * 8. Peer already in room cannot join another
 */

import WebSocket from 'ws';

const SERVER_URL = process.env.WS_URL || 'ws://localhost:6736';
const TIMEOUT = 5000; // 5 second timeout per test

// ws.close() only *starts* the closing handshake, so a test could finish while
// the server still held its peers. Waiting for CLOSED keeps state from leaking
// between tests.
function closeAll(...sockets) {
  return Promise.all(sockets.map((ws) => new Promise((resolve) => {
    if (!ws || ws.readyState === WebSocket.CLOSED) {
      resolve();
      return;
    }
    const done = setTimeout(resolve, TIMEOUT);
    ws.once('close', () => {
      clearTimeout(done);
      resolve();
    });
    ws.close();
  })));
}


// Test results
const results = {
  passed: 0,
  failed: 0,
  tests: []
};

// Utility: Create WebSocket connection and wait for it to be ready
async function createConnection() {
  const ws = new WebSocket(SERVER_URL);

  // Set up message listener immediately (before connection opens)
  const welcomePromise = new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      reject(new Error('Timeout waiting for welcome message'));
    }, TIMEOUT);

    function messageHandler(data) {
      try {
        const message = JSON.parse(data.toString());
        if (message.type === 'welcome') {
          clearTimeout(timeout);
          ws.off('message', messageHandler);
          resolve(message);
        }
      } catch (error) {
        // Ignore parse errors, wait for next message
      }
    }

    ws.on('message', messageHandler);
  });

  // Wait for connection to open
  await new Promise((resolve, reject) => {
    if (ws.readyState === WebSocket.OPEN) {
      resolve();
      return;
    }

    const timeout = setTimeout(() => {
      reject(new Error('Connection timeout'));
    }, TIMEOUT);

    ws.once('open', () => {
      clearTimeout(timeout);
      resolve();
    });

    ws.once('error', (error) => {
      clearTimeout(timeout);
      reject(error);
    });
  });

  // Wait for welcome message
  await welcomePromise;

  return ws;
}

// Utility: Wait for specific message type
function waitForMessage(ws, expectedType, timeoutMs = TIMEOUT) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      reject(new Error(`Timeout waiting for message type: ${expectedType}`));
    }, timeoutMs);

    function messageHandler(data) {
      try {
        const message = JSON.parse(data.toString());
        if (message.type === expectedType) {
          clearTimeout(timeout);
          ws.off('message', messageHandler);
          resolve(message);
        }
      } catch (error) {
        // Ignore parse errors, wait for next message
      }
    }

    ws.on('message', messageHandler);
  });
}

// Utility: Send message and wait for response
function sendAndWaitFor(ws, message, expectedType) {
  const promise = waitForMessage(ws, expectedType);
  ws.send(JSON.stringify(message));
  return promise;
}

// Utility: Register peer
async function registerPeer(ws, peerId) {
  return await sendAndWaitFor(ws, {
    type: 'register',
    peerId: peerId
  }, 'registered');
}

// Test runner
async function runTest(name, testFn) {
  try {
    console.log(`\n🧪 TEST: ${name}`);
    await testFn();
    console.log(`✅ PASS: ${name}`);
    results.passed++;
    results.tests.push({ name, status: 'PASS' });
  } catch (error) {
    console.log(`❌ FAIL: ${name}`);
    console.log(`   Error: ${error.message}`);
    results.failed++;
    results.tests.push({ name, status: 'FAIL', error: error.message });
  }
}

// ============================================================================
// TEST CASES
// ============================================================================

// Test 1: Create room
async function testCreateRoom() {
  const ws = await createConnection();
  await registerPeer(ws, '10000001-0001-4001-8001-000000000001');

  // Create room
  const response = await sendAndWaitFor(ws, {
    type: 'create-or-join-room', roomId: null, role: 'host'
  }, 'room-created');

  if (!response.roomId) {
    throw new Error('No roomId in response');
  }

  if (response.hostId !== '10000001-0001-4001-8001-000000000001') {
    throw new Error('Host ID mismatch');
  }

  // Verify roomId is a valid UUID format
  const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (!uuidRegex.test(response.roomId)) {
    throw new Error('Invalid room ID format (expected UUID)');
  }

  await closeAll(ws);
}

// Test 2: Join room
async function testJoinRoom() {
  const [host, caller] = await Promise.all([
    createConnection(),
    createConnection()
  ]);

  await Promise.all([
    registerPeer(host, '10000002-0002-4002-8002-000000000002'),
    registerPeer(caller, '20000002-0002-4002-8002-000000000002')
  ]);

  // Host creates room
  const createResponse = await sendAndWaitFor(host, {
    type: 'create-or-join-room', roomId: null, role: 'host'
  }, 'room-created');

  const roomId = createResponse.roomId;

  // Set up listener for peer-joined on host
  const peerJoinedPromise = waitForMessage(host, 'peer-joined');

  // Caller joins room
  const joinResponse = await sendAndWaitFor(caller, {
    type: 'create-or-join-room',
    roomId: roomId
  }, 'room-joined');

  // Verify caller got participant list
  if (joinResponse.roomId !== roomId) {
    throw new Error('Room ID mismatch in join response');
  }

  if (!Array.isArray(joinResponse.participants)) {
    throw new Error('Participants not an array');
  }

  if (joinResponse.participants.length !== 2) {
    throw new Error(`Expected 2 participants, got ${joinResponse.participants.length}`);
  }

  // Verify host received peer-joined event
  const peerJoined = await peerJoinedPromise;
  if (peerJoined.peerId !== '20000002-0002-4002-8002-000000000002') {
    throw new Error('Peer joined event has wrong peerId');
  }

  if (peerJoined.role !== 'guest') {
    throw new Error('Peer joined event has wrong role');
  }

  await closeAll(host);
  await closeAll(caller);
}

// Test 3: Multiple participants join
async function testMultipleParticipants() {
  const [host, caller1, caller2] = await Promise.all([
    createConnection(),
    createConnection(),
    createConnection()
  ]);

  await Promise.all([
    registerPeer(host, '10000003-0003-4003-8003-000000000003'),
    registerPeer(caller1, '2000003a-003a-400a-800a-00000000003a'),
    registerPeer(caller2, '2000003b-003b-400b-800b-00000000003b')
  ]);

  // Host creates room
  const createResponse = await sendAndWaitFor(host, {
    type: 'create-or-join-room', roomId: null, role: 'host'
  }, 'room-created');

  const roomId = createResponse.roomId;

  // First caller joins
  const peerJoined1Promise = waitForMessage(host, 'peer-joined');
  await sendAndWaitFor(caller1, {
    type: 'create-or-join-room',
    roomId: roomId
  }, 'room-joined');
  await peerJoined1Promise;

  // Second caller joins - both host AND caller1 should get peer-joined
  const [hostNotif, caller1Notif] = await Promise.all([
    waitForMessage(host, 'peer-joined'),
    waitForMessage(caller1, 'peer-joined'),
    sendAndWaitFor(caller2, {
      type: 'create-or-join-room',
      roomId: roomId
    }, 'room-joined')
  ]);

  if (hostNotif.peerId !== '2000003b-003b-400b-800b-00000000003b') {
    throw new Error('Host did not receive correct peer-joined');
  }

  if (caller1Notif.peerId !== '2000003b-003b-400b-800b-00000000003b') {
    throw new Error('Caller1 did not receive correct peer-joined');
  }

  await closeAll(host);
  await closeAll(caller1);
  await closeAll(caller2);
}

// Test 4: Participant disconnect triggers peer-left
async function testParticipantDisconnect() {
  const [host, caller] = await Promise.all([
    createConnection(),
    createConnection()
  ]);

  await Promise.all([
    registerPeer(host, '10000004-0004-4004-8004-000000000004'),
    registerPeer(caller, '20000004-0004-4004-8004-000000000004')
  ]);

  // Create and join room
  const createResponse = await sendAndWaitFor(host, {
    type: 'create-or-join-room', roomId: null, role: 'host'
  }, 'room-created');

  // Arm the host's listener BEFORE the caller joins. The server sends
  // peer-joined to the host concurrently with room-joined to the caller, so
  // attaching afterwards can miss it entirely and time out.
  const peerJoinedPromise = waitForMessage(host, 'peer-joined');

  await sendAndWaitFor(caller, {
    type: 'create-or-join-room',
    roomId: createResponse.roomId
  }, 'room-joined');

  await peerJoinedPromise;

  // Set up listener for peer-left
  const peerLeftPromise = waitForMessage(host, 'peer-left');

  // Caller disconnects
  await closeAll(caller);

  // Host should receive peer-left
  const peerLeft = await peerLeftPromise;
  if (peerLeft.peerId !== '20000004-0004-4004-8004-000000000004') {
    throw new Error('Peer left event has wrong peerId');
  }

  await closeAll(host);
}

// Test 5: Last participant leaves - room should be deleted
async function testLastParticipantLeaves() {
  const ws = await createConnection();
  await registerPeer(ws, '10000005-0005-4005-8005-000000000005');

  // Create room
  const createResponse = await sendAndWaitFor(ws, {
    type: 'create-or-join-room', roomId: null, role: 'host'
  }, 'room-created');

  const roomId = createResponse.roomId;

  // Disconnect (last participant leaves)
  await closeAll(ws);

  // Wait a bit for cleanup
  await new Promise(resolve => setTimeout(resolve, 100));

  // Try to join the now-deleted room
  const newWs = await createConnection();
  await registerPeer(newWs, '30000005-0005-4005-8005-000000000005');

  const errorResponse = await sendAndWaitFor(newWs, {
    type: 'create-or-join-room',
    roomId: roomId
  }, 'error');

  if (errorResponse.code !== 'no-room') {
    throw new Error('Expected error about room not existing');
  }

  await closeAll(newWs);
}

// Test 6: Join non-existent room
async function testJoinNonExistentRoom() {
  const ws = await createConnection();
  await registerPeer(ws, '20000006-0006-4006-8006-000000000006');

  const errorResponse = await sendAndWaitFor(ws, {
    type: 'create-or-join-room',
    roomId: 'fake-room-id-12345'
  }, 'error');

  if (errorResponse.code !== 'no-room') {
    throw new Error('Expected error about room not existing');
  }

  await closeAll(ws);
}

// Test 7: Each create-room gets unique ID
async function testUniqueRoomIds() {
  const [host1, host2] = await Promise.all([
    createConnection(),
    createConnection()
  ]);

  await Promise.all([
    registerPeer(host1, '1000007a-007a-400a-800a-00000000007a'),
    registerPeer(host2, '1000007b-007b-400b-800b-00000000007b')
  ]);

  const [response1, response2] = await Promise.all([
    sendAndWaitFor(host1, { type: 'create-or-join-room', roomId: null, role: 'host' }, 'room-created'),
    sendAndWaitFor(host2, { type: 'create-or-join-room', roomId: null, role: 'host' }, 'room-created')
  ]);

  if (response1.roomId === response2.roomId) {
    throw new Error('Room IDs should be unique');
  }

  await closeAll(host1);
  await closeAll(host2);
}

// Test 8: Peer already in room cannot join another
async function testCannotJoinMultipleRooms() {
  const [host1, host2, caller] = await Promise.all([
    createConnection(),
    createConnection(),
    createConnection()
  ]);

  await Promise.all([
    registerPeer(host1, '1000008a-008a-400a-800a-00000000008a'),
    registerPeer(host2, '1000008b-008b-400b-800b-00000000008b'),
    registerPeer(caller, '20000008-0008-4008-8008-000000000008')
  ]);

  // Create two rooms
  const [room1, room2] = await Promise.all([
    sendAndWaitFor(host1, { type: 'create-or-join-room', roomId: null, role: 'host' }, 'room-created'),
    sendAndWaitFor(host2, { type: 'create-or-join-room', roomId: null, role: 'host' }, 'room-created')
  ]);

  // Arm before joining -- peer-joined races room-joined (see above).
  const host1PeerJoined = waitForMessage(host1, 'peer-joined');

  // Caller joins room 1
  await sendAndWaitFor(caller, {
    type: 'create-or-join-room',
    roomId: room1.roomId
  }, 'room-joined');

  await host1PeerJoined;

  // Try to join room 2 (should fail)
  const errorResponse = await sendAndWaitFor(caller, {
    type: 'create-or-join-room',
    roomId: room2.roomId
  }, 'error');

  if (!errorResponse.message.includes('already in room')) {
    throw new Error('Expected error about already being in a room');
  }

  await closeAll(host1);
  await closeAll(host2);
  await closeAll(caller);
}

// Test 9: Cannot create/join room without registering
async function testMustRegisterFirst() {
  const ws = await createConnection();

  // Try to create room without registering
  const createError = await sendAndWaitFor(ws, {
    type: 'create-or-join-room', roomId: null, role: 'host'
  }, 'error');

  if (!createError.message.includes('Must register')) {
    throw new Error('Expected error about needing to register');
  }

  await closeAll(ws);
}

// ============================================================================
// RUN ALL TESTS
// ============================================================================

async function runAllTests() {
  console.log('========================================');
  console.log('Room Management System Tests');
  console.log('========================================');

  await runTest('1. Create room', testCreateRoom);
  await runTest('2. Join room', testJoinRoom);
  await runTest('3. Multiple participants join', testMultipleParticipants);
  await runTest('4. Participant disconnect triggers peer-left', testParticipantDisconnect);
  await runTest('5. Last participant leaves - room deleted', testLastParticipantLeaves);
  await runTest('6. Join non-existent room', testJoinNonExistentRoom);
  await runTest('7. Each create-room gets unique ID', testUniqueRoomIds);
  await runTest('8. Peer already in room cannot join another', testCannotJoinMultipleRooms);
  await runTest('9. Cannot create/join room without registering', testMustRegisterFirst);

  // Print summary
  console.log('\n========================================');
  console.log('Test Summary');
  console.log('========================================');
  console.log(`Total: ${results.passed + results.failed}`);
  console.log(`✅ Passed: ${results.passed}`);
  console.log(`❌ Failed: ${results.failed}`);

  if (results.failed > 0) {
    console.log('\nFailed tests:');
    results.tests
      .filter(t => t.status === 'FAIL')
      .forEach(t => console.log(`  - ${t.name}: ${t.error}`));
  }

  console.log('========================================\n');

  // Exit with appropriate code
  process.exit(results.failed > 0 ? 1 : 0);
}

// Run tests
runAllTests().catch((error) => {
  console.error('Fatal error running tests:', error);
  process.exit(1);
});
