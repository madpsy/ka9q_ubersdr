package main

import (
	"bytes"
	"net"
	"sync/atomic"
	"testing"
	"time"
)

func newTestTracker() *FrontendStatusTracker {
	return &FrontendStatusTracker{
		frontendStatus: make(map[uint32]*FrontendStatus),
		channelStatus:  make(map[uint32]*ChannelStatus),
		captureRefs:    make(map[uint32]captureRef),
		captureRefAt:   make(map[uint32]time.Time),
		debugLogged:    make(map[uint32]bool),
	}
}

// The hook gets each STATUS packet's payload, once, after the tracker has filed
// it -- so anything the hook looks up in the cache is already current.
func TestStatusHookGetsPacketAfterFiling(t *testing.T) {
	fst := newTestTracker()
	const ssrc = 0x1234
	payload := statusPacket(ssrc, 12000, false, 0, 0, 0)

	var calls int
	var got []byte
	var filedFirst bool
	fst.SetStatusHook(func(p []byte) {
		calls++
		got = append([]byte(nil), p...)
		filedFirst = fst.GetChannelStatus(ssrc) != nil
	})

	fst.handlePacket(append([]byte{pktTypeStatus}, payload...))

	if calls != 1 {
		t.Fatalf("hook called %d times, want 1", calls)
	}
	if !bytes.Equal(got, payload) {
		t.Errorf("hook got %x, want the payload %x", got, payload)
	}
	if !filedFirst {
		t.Error("hook ran before the tracker filed the packet")
	}
}

// Commands (our own, looped back on the status group) and runts reach neither
// the cache nor the hook, as before.
func TestStatusHookIgnoresNonStatus(t *testing.T) {
	fst := newTestTracker()
	var calls int
	fst.SetStatusHook(func([]byte) { calls++ })

	const ssrc = 0x5678
	fst.handlePacket(append([]byte{1}, statusPacket(ssrc, 12000, false, 0, 0, 0)...)) // CMD
	fst.handlePacket([]byte{pktTypeStatus})
	fst.handlePacket(nil)

	if calls != 0 {
		t.Errorf("hook called %d times for non-STATUS packets", calls)
	}
	if fst.GetChannelStatus(ssrc) != nil {
		t.Error("a command packet was filed as status")
	}
}

// SetStatusHook(nil) must not return while a call to the old hook is running:
// UserSpectrumManager.Stop relies on it before waiting on its WaitGroup.
func TestSetStatusHookNilWaitsForCallInProgress(t *testing.T) {
	fst := newTestTracker()
	entered := make(chan struct{})
	release := make(chan struct{})
	var calls atomic.Int32
	fst.SetStatusHook(func([]byte) {
		if calls.Add(1) == 1 {
			close(entered)
			<-release
		}
	})

	pkt := append([]byte{pktTypeStatus}, statusPacket(0x9abc, 12000, false, 0, 0, 0)...)
	go fst.handlePacket(pkt)
	<-entered

	cleared := make(chan struct{})
	go func() {
		fst.SetStatusHook(nil)
		close(cleared)
	}()

	select {
	case <-cleared:
		t.Fatal("SetStatusHook(nil) returned while the hook was still running")
	case <-time.After(50 * time.Millisecond):
	}

	close(release)
	select {
	case <-cleared:
	case <-time.After(time.Second):
		t.Fatal("SetStatusHook(nil) did not return after the hook finished")
	}

	fst.handlePacket(pkt)
	if n := calls.Load(); n != 1 {
		t.Errorf("old hook called %d times, want 1 (none after it was cleared)", n)
	}
}

// Stop detaches the spectrum manager from the tracker it shares.
func TestUserSpectrumManagerStopDetachesHook(t *testing.T) {
	fst := newTestTracker()
	usm := &UserSpectrumManager{
		running:       true,
		stopChan:      make(chan struct{}),
		sharedTracker: fst,
		dispatchSem:   make(chan struct{}, 1),
	}
	fst.SetStatusHook(usm.statusFromTracker)

	usm.Stop()

	fst.hookMu.RLock()
	defer fst.hookMu.RUnlock()
	if fst.statusHook != nil {
		t.Error("status hook still set after Stop")
	}
}

// A channel's periodic status goes to its data group on the status port.  The
// listener joins that group itself, so the packet arrives even when no other
// socket has joined it -- which is all that delivered it before, through the
// kernel's IP_MULTICAST_ALL default.
func TestStatusListenerReceivesDataGroupStatus(t *testing.T) {
	iface := multicastTestInterface(t)

	const port = 25006
	statusAddr := &net.UDPAddr{IP: net.IPv4(239, 77, 1, 1), Port: port}
	dataAddr := &net.UDPAddr{IP: net.IPv4(239, 77, 1, 2), Port: 25004}

	fst := newTestTracker()
	fst.stopListener = make(chan struct{})
	if err := fst.StartStatusListener(statusAddr, iface, dataAddr); err != nil {
		t.Skipf("no multicast here: %v", err)
	}
	defer fst.Stop()

	got := make(chan []byte, 4)
	fst.SetStatusHook(func(p []byte) { got <- append([]byte(nil), p...) })

	tx, err := net.DialUDP("udp4", nil, &net.UDPAddr{IP: dataAddr.IP, Port: port})
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer tx.Close()

	const ssrc = 0x2468
	payload := statusPacket(ssrc, 12000, false, 0, 0, 0)
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if _, err := tx.Write(append([]byte{pktTypeStatus}, payload...)); err != nil {
			t.Fatalf("send: %v", err)
		}
		select {
		case p := <-got:
			if !bytes.Equal(p, payload) {
				t.Fatalf("hook got %x, want %x", p, payload)
			}
			if fst.GetChannelStatus(ssrc) == nil {
				t.Fatal("data-group status reached the hook but was not filed")
			}
			return
		case <-time.After(200 * time.Millisecond):
		}
	}
	t.Fatal("status sent to the data group on the status port never arrived")
}

// multicastTestInterface returns an up, multicast-capable, non-loopback
// interface with an IPv4 address, or skips the test.
func multicastTestInterface(t *testing.T) *net.Interface {
	t.Helper()
	ifaces, err := net.Interfaces()
	if err != nil {
		t.Skipf("interfaces: %v", err)
	}
	for i := range ifaces {
		ifc := &ifaces[i]
		if ifc.Flags&net.FlagUp == 0 || ifc.Flags&net.FlagMulticast == 0 || ifc.Flags&net.FlagLoopback != 0 {
			continue
		}
		addrs, _ := ifc.Addrs()
		for _, a := range addrs {
			if ipn, ok := a.(*net.IPNet); ok && ipn.IP.To4() != nil {
				return ifc
			}
		}
	}
	t.Skip("no multicast-capable interface")
	return nil
}
