"""Tests for flrig_control: what a rig in a DATA mode is told.

A real XML-RPC server stands in for flrig.

Run with:  python3 -m unittest test_flrig_control -v
"""

import threading
import unittest
from xmlrpc.server import SimpleXMLRPCServer

from flrig_control import FlrigClient


class FakeFlrig:
    def __init__(self, mode):
        self.mode = mode
        self.written = []
        self.server = SimpleXMLRPCServer(('127.0.0.1', 0), logRequests=False, allow_none=True)
        self.server.register_introspection_functions()
        self.server.register_function(lambda: self.mode, 'rig.get_mode')
        self.server.register_function(self.set_mode, 'rig.set_mode')
        self.server.register_function(lambda: '14074000', 'rig.get_vfo')
        self.server.register_function(lambda: 'Fake', 'rig.get_xcvr')
        self.server.register_function(lambda: 'A', 'rig.get_AB')
        self.server.register_function(lambda v: 0, 'rig.set_AB')
        self.port = self.server.server_address[1]
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def set_mode(self, mode):
        self.mode = mode
        self.written.append(mode)
        return 0

    def close(self):
        self.server.shutdown()
        self.server.server_close()


class TestDataModes(unittest.TestCase):
    def rig(self, mode):
        fake = FakeFlrig(mode)
        self.addCleanup(fake.close)
        client = FlrigClient('127.0.0.1', fake.port)
        client.connect()
        return fake, client

    def test_data_mode_is_left_alone(self):
        for rig_mode, sent in (('USB-D1', 'USB'), ('USB-D', 'usb'), ('LSB-D3', 'LSB'), ('FM-D', 'FM')):
            fake, client = self.rig(rig_mode)
            client.set_mode(sent)
            self.assertEqual((fake.mode, fake.written), (rig_mode, []))

    def test_other_changes_still_go(self):
        for rig_mode, sent in (('USB-D1', 'LSB'), ('USB', 'LSB'), ('CW', 'USB'), ('FM-D', 'AM')):
            fake, client = self.rig(rig_mode)
            client.set_mode(sent)
            self.assertEqual(fake.written, [sent])


if __name__ == '__main__':
    unittest.main()
