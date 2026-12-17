// Bundle entry for the packet length wire-request test.
const { AudioConnection } = require('../src/radio/audio-connection.js');
const c = require('../src/radio/constants.js');
module.exports = {
    AudioConnection,
    PACKET_MS_EFFICIENCY: c.PACKET_MS_EFFICIENCY,
    PACKET_MS_LATENCY: c.PACKET_MS_LATENCY,
    serverOffersPacketMs: c.serverOffersPacketMs,
};
