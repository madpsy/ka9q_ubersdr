package main

import (
	"bufio"
	"errors"
	"fmt"
	"log"
	"math/rand/v2"
	"net"
	"strconv"
	"strings"
	"sync"
	"time"
)

// RotctlClient represents a client connection to a Hamlib rotctld daemon
// for controlling antenna rotators over TCP/IP using the rotctl protocol.
type RotctlClient struct {
	host              string
	port              int
	conn              net.Conn
	reader            *bufio.Reader
	connected         bool
	mu                sync.Mutex
	timeout           time.Duration
	autoReconnect     bool
	initialRetryDelay time.Duration
	maxRetryDelay     time.Duration
}

// Position represents the azimuth and elevation of an antenna rotator
type Position struct {
	Azimuth   float64 // Azimuth in degrees (0-360)
	Elevation float64 // Elevation in degrees (-90 to +90, typically 0-90)
}

// RotatorInfo contains information about the rotator capabilities
type RotatorInfo struct {
	Model        string
	MinAzimuth   float64
	MaxAzimuth   float64
	MinElevation float64
	MaxElevation float64
	HasElevation bool
}

// NewRotctlClient creates a new rotctl client instance
func NewRotctlClient(host string, port int) *RotctlClient {
	return &RotctlClient{
		host:              host,
		port:              port,
		connected:         false,
		timeout:           5 * time.Second,
		autoReconnect:     true,
		initialRetryDelay: 1 * time.Second,
		maxRetryDelay:     60 * time.Second,
	}
}

// SetTimeout sets the network timeout for operations
func (r *RotctlClient) SetTimeout(timeout time.Duration) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.timeout = timeout
}

// SetAutoReconnect enables or disables automatic reconnection on connection failure
func (r *RotctlClient) SetAutoReconnect(enabled bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.autoReconnect = enabled
}

// SetInitialRetryDelay sets the initial delay for the first reconnection attempt
func (r *RotctlClient) SetInitialRetryDelay(delay time.Duration) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.initialRetryDelay = delay
}

// SetMaxRetryDelay sets the maximum delay between reconnection attempts
func (r *RotctlClient) SetMaxRetryDelay(delay time.Duration) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.maxRetryDelay = delay
}

// Connect establishes a connection to the rotctld daemon
func (r *RotctlClient) Connect() error {
	r.mu.Lock()
	defer r.mu.Unlock()

	if r.connected {
		return fmt.Errorf("already connected")
	}

	return r.connectLocked()
}

// connectLocked performs the actual connection (must be called with lock held)
func (r *RotctlClient) connectLocked() error {
	addr := net.JoinHostPort(r.host, fmt.Sprint(r.port))
	conn, err := net.DialTimeout("tcp", addr, r.timeout)
	if err != nil {
		return fmt.Errorf("failed to connect to rotctld at %s: %w", addr, err)
	}

	r.conn = conn
	r.reader = bufio.NewReader(conn)
	r.connected = true

	return nil
}

// reconnect attempts to reconnect to the rotctld daemon with exponential backoff
// Retries indefinitely with exponential backoff up to maxRetryDelay
func (r *RotctlClient) reconnect() error {
	r.mu.Lock()

	if r.connected {
		r.mu.Unlock()
		return nil // Already connected
	}

	// Close any existing connection
	if r.conn != nil {
		r.conn.Close()
		r.conn = nil
		r.reader = nil
	}

	r.mu.Unlock()

	// Exponential backoff with unlimited retries
	delay := r.initialRetryDelay
	attempt := 1

	for {
		r.mu.Lock()
		if err := r.connectLocked(); err == nil {
			r.mu.Unlock()
			return nil // Successfully reconnected
		}
		r.mu.Unlock()

		// Log the attempt (could be replaced with proper logging)
		if attempt == 1 || attempt%10 == 0 {
			// Log every 10th attempt to avoid spam
			fmt.Printf("Reconnection attempt %d failed, retrying in %v...\n", attempt, delay)
		}

		// Sleep with current delay
		time.Sleep(delay)

		// Exponential backoff: double the delay, but cap at maxRetryDelay
		delay *= 2
		if delay > r.maxRetryDelay {
			delay = r.maxRetryDelay
		}

		attempt++
	}
}

// Disconnect closes the connection to the rotctld daemon
func (r *RotctlClient) Disconnect() error {
	r.mu.Lock()
	defer r.mu.Unlock()

	return r.disconnectLocked()
}

// disconnectLocked performs the actual disconnection (must be called with lock held)
func (r *RotctlClient) disconnectLocked() error {
	if !r.connected {
		return nil
	}

	var err error
	if r.conn != nil {
		err = r.conn.Close()
		r.conn = nil
		r.reader = nil
	}

	r.connected = false
	return err
}

// IsConnected returns the current connection status
func (r *RotctlClient) IsConnected() bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.connected
}

// sendCommand sends a command to rotctld and returns the response
func (r *RotctlClient) sendCommand(cmd string) (string, error) {
	return r.sendCommandWithRetry(cmd, true)
}

// sendCommandWithRetry sends a command with optional automatic retry on connection failure
func (r *RotctlClient) sendCommandWithRetry(cmd string, allowRetry bool) (string, error) {
	r.mu.Lock()

	if !r.connected || r.conn == nil {
		r.mu.Unlock()

		// Try to reconnect if auto-reconnect is enabled
		if allowRetry && r.autoReconnect {
			if err := r.reconnect(); err != nil {
				return "", fmt.Errorf("not connected and reconnection failed: %w", err)
			}
			// Retry the command once after reconnection
			return r.sendCommandWithRetry(cmd, false)
		}

		return "", fmt.Errorf("not connected to rotctld")
	}

	// Set write deadline
	if err := r.conn.SetWriteDeadline(time.Now().Add(r.timeout)); err != nil {
		r.mu.Unlock()
		return "", fmt.Errorf("failed to set write deadline: %w", err)
	}

	// Send command with newline
	_, err := r.conn.Write([]byte(cmd + "\n"))
	if err != nil {
		r.disconnectLocked()
		r.mu.Unlock()

		// Try to reconnect if auto-reconnect is enabled
		if allowRetry && r.autoReconnect {
			if reconnErr := r.reconnect(); reconnErr == nil {
				// Retry the command once after reconnection
				return r.sendCommandWithRetry(cmd, false)
			}
		}

		return "", fmt.Errorf("failed to send command: %w", err)
	}

	// Set read deadline
	if err := r.conn.SetReadDeadline(time.Now().Add(r.timeout)); err != nil {
		r.mu.Unlock()
		return "", fmt.Errorf("failed to set read deadline: %w", err)
	}

	// Read response
	var response strings.Builder
	for {
		line, err := r.reader.ReadString('\n')
		if err != nil {
			r.disconnectLocked()
			r.mu.Unlock()

			// Try to reconnect if auto-reconnect is enabled
			if allowRetry && r.autoReconnect {
				if reconnErr := r.reconnect(); reconnErr == nil {
					// Retry the command once after reconnection
					return r.sendCommandWithRetry(cmd, false)
				}
			}

			return "", fmt.Errorf("failed to read response: %w", err)
		}

		response.WriteString(line)

		// Check if this is the end of the response
		// RPRT responses indicate end of command
		if strings.HasPrefix(line, "RPRT") {
			break
		}

		// For query commands, we expect data followed by RPRT or just data
		// If we got data and the next line would be RPRT, we're done
		if !strings.HasPrefix(cmd, "\\") && len(strings.TrimSpace(line)) > 0 {
			// Peek to see if next line is RPRT
			peek, _ := r.reader.Peek(4)
			if len(peek) >= 4 && string(peek[:4]) == "RPRT" {
				// Read the RPRT line
				rprtLine, _ := r.reader.ReadString('\n')
				response.WriteString(rprtLine)
				break
			}
			// For position queries, we expect two lines (azimuth and elevation)
			if cmd == "p" {
				line2, err := r.reader.ReadString('\n')
				if err != nil {
					r.disconnectLocked()
					r.mu.Unlock()

					// Try to reconnect if auto-reconnect is enabled
					if allowRetry && r.autoReconnect {
						if reconnErr := r.reconnect(); reconnErr == nil {
							// Retry the command once after reconnection
							return r.sendCommandWithRetry(cmd, false)
						}
					}

					return "", fmt.Errorf("failed to read second line: %w", err)
				}
				response.WriteString(line2)
				break
			}
		}
	}

	r.mu.Unlock()
	return response.String(), nil
}

// rotctldError is rotctld refusing a command: the code of its "RPRT n" answer.
type rotctldError struct{ code int }

func (e *rotctldError) Error() string {
	return fmt.Sprintf("rotctld error: RPRT %d (%s)", e.code, getErrorMessage(e.code))
}

// errGarbledReply: an answer to "p" that isn't a position.
var errGarbledReply = errors.New("invalid position response")

// rotctld has no lock between its clients (Hamlib's tests/rotctld.c starts a thread per connection and lets each
// talk to the rotator when it likes; rigctld has one, rotctld never did). So while another program uses the same
// rotctld, two exchanges with the rotator can overlap on its serial line: rotctld then answers RPRT -8 (protocol
// error), or -5 (timed out) or -6 (IO error), or a reply that doesn't parse. Asked again a moment later, the rotator
// answers properly. The wait is random so that the retry misses the other client's next poll as well: two clients
// polling once a second on their own timers drift into step and would otherwise collide on every poll for a minute
// or more.
const (
	collisionRetryMin = 100 * time.Millisecond
	collisionRetryMax = 400 * time.Millisecond
)

// collided reports whether err is what a collision with another rotctld client looks like.
func collided(err error) bool {
	var re *rotctldError
	if errors.As(err, &re) {
		return re.code == -5 || re.code == -6 || re.code == -8
	}
	return errors.Is(err, errGarbledReply)
}

// retryCollision runs f, and once more after a random wait if it failed as a collision does.
func retryCollision[T any](f func() (T, error)) (T, error) {
	v, err := f()
	if collided(err) {
		time.Sleep(collisionRetryMin + rand.N(collisionRetryMax-collisionRetryMin))
		v, err = f()
	}
	return v, err
}

// command sends a command whose answer is only "RPRT n", retried after a collision.
func (r *RotctlClient) command(cmd string) error {
	_, err := retryCollision(func() (struct{}, error) {
		response, err := r.sendCommand(cmd)
		if err != nil {
			return struct{}{}, err
		}
		return struct{}{}, checkResponse(response)
	})
	return err
}

// checkResponse checks if the response indicates success
func checkResponse(response string) error {
	lines := strings.Split(strings.TrimSpace(response), "\n")
	for _, line := range lines {
		if strings.HasPrefix(line, "RPRT") {
			parts := strings.Fields(line)
			if len(parts) >= 2 {
				code, err := strconv.Atoi(parts[1])
				if err != nil {
					return fmt.Errorf("invalid RPRT response: %s", line)
				}
				if code != 0 {
					return &rotctldError{code}
				}
			}
		}
	}
	return nil
}

// getErrorMessage returns a human-readable error message for RPRT codes
func getErrorMessage(code int) string {
	messages := map[int]string{
		-1:  "invalid parameter",
		-2:  "invalid configuration",
		-3:  "out of memory",
		-4:  "not implemented",
		-5:  "communication timed out",
		-6:  "IO error",
		-7:  "internal error",
		-8:  "protocol error",
		-9:  "command rejected",
		-10: "argument error",
		-11: "invalid VFO",
		-12: "argument out of range",
	}
	if msg, ok := messages[code]; ok {
		return msg
	}
	return "unknown error"
}

// GetPosition retrieves the current position of the rotator, asking again after a collision with another client
// of the same rotctld.
func (r *RotctlClient) GetPosition() (*Position, error) {
	return retryCollision(r.getPositionOnce)
}

func (r *RotctlClient) getPositionOnce() (*Position, error) {
	response, err := r.sendCommand("p")
	if err != nil {
		return nil, err
	}

	// rotctld refused (e.g. "RPRT -8" when the rotator's answer was garbled): its own error, not a parse failure.
	if err := checkResponse(response); err != nil {
		return nil, err
	}

	// Parse response format: "AZ=xxx  EL=yyy" or two lines with numbers
	responseStr := strings.TrimSpace(response)

	// Check if response contains "AZ=" and "EL=" (GS-232B format)
	if strings.Contains(responseStr, "AZ=") && strings.Contains(responseStr, "EL=") {
		var azimuth, elevation float64

		// Extract azimuth value after "AZ="
		azStart := strings.Index(responseStr, "AZ=")
		if azStart != -1 {
			azStr := responseStr[azStart+3:]
			// Find the end of the azimuth number (space or EL=)
			azEnd := strings.IndexAny(azStr, " E")
			if azEnd != -1 {
				azStr = azStr[:azEnd]
			}
			azimuth, err = strconv.ParseFloat(strings.TrimSpace(azStr), 64)
			if err != nil {
				return nil, fmt.Errorf("%w: failed to parse azimuth from '%s': %v", errGarbledReply, azStr, err)
			}
		}

		// Extract elevation value after "EL="
		elStart := strings.Index(responseStr, "EL=")
		if elStart != -1 {
			elStr := responseStr[elStart+3:]
			// Find the end of the elevation number (newline or end of string)
			elEnd := strings.IndexAny(elStr, "\r\n")
			if elEnd != -1 {
				elStr = elStr[:elEnd]
			}
			elevation, err = strconv.ParseFloat(strings.TrimSpace(elStr), 64)
			if err != nil {
				return nil, fmt.Errorf("%w: failed to parse elevation from '%s': %v", errGarbledReply, elStr, err)
			}
		}

		return &Position{
			Azimuth:   azimuth,
			Elevation: elevation,
		}, nil
	}

	// Fallback: try parsing as two lines with numbers (standard rotctld format)
	lines := strings.Split(responseStr, "\n")
	if len(lines) < 2 {
		return nil, fmt.Errorf("%w: expected 'AZ=xxx EL=yyy' or 2 lines, got: %s", errGarbledReply, responseStr)
	}

	azimuth, err := strconv.ParseFloat(strings.TrimSpace(lines[0]), 64)
	if err != nil {
		return nil, fmt.Errorf("%w: failed to parse azimuth: %v", errGarbledReply, err)
	}

	elevation, err := strconv.ParseFloat(strings.TrimSpace(lines[1]), 64)
	if err != nil {
		return nil, fmt.Errorf("%w: failed to parse elevation: %v", errGarbledReply, err)
	}

	return &Position{
		Azimuth:   azimuth,
		Elevation: elevation,
	}, nil
}

// SetPosition sets the rotator to the specified position
func (r *RotctlClient) SetPosition(azimuth, elevation float64) error {
	// Round to nearest integer for cleaner commands
	azimuthRounded := float64(int(azimuth + 0.5))
	elevationRounded := float64(int(elevation + 0.5))

	log.Printf("Rotator: Setting position to azimuth=%.0f°, elevation=%.0f°", azimuthRounded, elevationRounded)

	if err := r.command(fmt.Sprintf("P %.0f %.0f", azimuthRounded, elevationRounded)); err != nil {
		log.Printf("Rotator: Failed to set position: %v", err)
		return err
	}

	log.Printf("Rotator: Successfully set position to azimuth=%.0f°, elevation=%.0f°", azimuthRounded, elevationRounded)
	return nil
}

// SetAzimuth sets only the azimuth, keeping elevation at 0
func (r *RotctlClient) SetAzimuth(azimuth float64) error {
	log.Printf("Rotator: Setting azimuth to %.1f°", azimuth)

	// Always set elevation to 0 for azimuth-only rotators
	return r.SetPosition(azimuth, 0)
}

// SetElevation sets only the elevation, keeping azimuth unchanged
func (r *RotctlClient) SetElevation(elevation float64) error {
	log.Printf("Rotator: Setting elevation to %.1f°", elevation)

	// Get current position first
	pos, err := r.GetPosition()
	if err != nil {
		log.Printf("Rotator: Failed to get current position: %v", err)
		return fmt.Errorf("failed to get current position: %w", err)
	}

	return r.SetPosition(pos.Azimuth, elevation)
}

// Stop stops any ongoing rotator movement
func (r *RotctlClient) Stop() error {
	return r.command("S")
}

// Park moves the rotator to its park position
func (r *RotctlClient) Park() error {
	return r.command("K")
}

// Reset resets the rotator
func (r *RotctlClient) Reset() error {
	response, err := r.sendCommand("R")
	if err != nil {
		return err
	}

	return checkResponse(response)
}

// Move initiates movement to the specified position (non-blocking)
func (r *RotctlClient) Move(azimuth, elevation float64) error {
	return r.command(fmt.Sprintf("M %.6f %.6f", azimuth, elevation))
}

// GetInfo retrieves information about the rotator
func (r *RotctlClient) GetInfo() (*RotatorInfo, error) {
	response, err := r.sendCommand("_")
	if err != nil {
		return nil, err
	}

	// Parse the info response
	info := &RotatorInfo{
		Model:        "Unknown",
		MinAzimuth:   0,
		MaxAzimuth:   360,
		MinElevation: 0,
		MaxElevation: 90,
		HasElevation: true,
	}

	// The response format varies, but typically includes model info
	lines := strings.Split(strings.TrimSpace(response), "\n")
	if len(lines) > 0 {
		info.Model = strings.TrimSpace(lines[0])
	}

	return info, nil
}

// DumpState retrieves the complete state and capabilities of the rotator
func (r *RotctlClient) DumpState() (string, error) {
	response, err := r.sendCommand("\\dump_state")
	if err != nil {
		return "", err
	}

	return response, nil
}

// RotatorState holds the current state of the rotator for application use
type RotatorState struct {
	Position  *Position
	Moving    bool
	LastError error
	UpdatedAt time.Time
	// MoveError is set when position verification gives up on a target. Unlike
	// LastError (the last rotctld call), a successful position read does not
	// clear it: only the rotator actually moving does. MoveErrorAt is when it
	// was set, so callers can tell whether their own command failed.
	MoveError      error
	MoveErrorAt    time.Time
	TargetPosition *Position // nil when no target is set (e.g. after stop or arrival)
}

// PositionSample represents a position measurement at a specific time
type PositionSample struct {
	Position  Position
	Timestamp time.Time
}

// MovementTrend represents analysis of rotator movement over time
type MovementTrend struct {
	IsRealMovement      bool
	NetAzimuthChange    float64
	NetElevationChange  float64
	MaxJitter           float64
	ConsistentDirection bool
}

// RotatorController manages rotator state and provides thread-safe access
type RotatorController struct {
	client             *RotctlClient
	state              *RotatorState
	mu                 sync.RWMutex
	targetPos          *Position
	verifyPosition     bool // Enable position verification
	positionHistory    []PositionSample
	historySize        int
	jitterThreshold    float64
	trendThreshold     float64
	minSamplesForTrend int
	commandStartTime   time.Time
	lastMovementTime   time.Time
	retryCount         int
	maxRetries         int
	retryTimeout       time.Duration
	stuckThreshold     time.Duration
	settleThreshold    time.Duration
	successTolerance   float64
	closeTolerance     float64
	moveErrorPos       Position // where the rotator was when MoveError was set
}

// closeTolerancePercent sets the "close enough" stop as a percentage of the
// configured tolerance. A rotator that stops beyond the tolerance but within
// this (e.g. 2° tolerance -> 5°) is accepted rather than retried, because the
// controller's own deadband won't act on such a small correction.
const closeTolerancePercent = 250.0

// NewRotatorController creates a new rotator controller. tolerance is how close
// in degrees the rotator must get for a move to count as reached.
func NewRotatorController(host string, port int, verifyPosition bool, tolerance float64) *RotatorController {
	closeTolerance := tolerance * closeTolerancePercent / 100
	return &RotatorController{
		client: NewRotctlClient(host, port),
		state: &RotatorState{
			Position:  &Position{Azimuth: 0, Elevation: 0},
			Moving:    false,
			UpdatedAt: time.Now(),
		},
		verifyPosition:     verifyPosition,
		positionHistory:    make([]PositionSample, 0, 5),
		historySize:        5,
		jitterThreshold:    3.0,              // ±3° oscillation is considered noise
		trendThreshold:     5.0,              // Must move 5° net to be "definitely moving"
		minSamplesForTrend: 3,                // Need 3 samples to detect trend
		maxRetries:         3,                // Maximum retry attempts
		retryTimeout:       90 * time.Second, // 90 seconds per attempt
		stuckThreshold:     30 * time.Second, // Declare stuck after 30s of no movement
		settleThreshold:    10 * time.Second, // Stopped within closeTolerance for 10s = done
		successTolerance:   tolerance,        // Within tolerance = success
		closeTolerance:     closeTolerance,   // After timeout or settling = close enough
	}
}

// Connect connects to the rotctld daemon
func (rc *RotatorController) Connect() error {
	return rc.client.Connect()
}

// Disconnect disconnects from the rotctld daemon
func (rc *RotatorController) Disconnect() error {
	return rc.client.Disconnect()
}

// UpdateState polls the rotator and updates the cached state
func (rc *RotatorController) UpdateState() error {
	pos, err := rc.client.GetPosition()
	now := time.Now()

	rc.mu.Lock()
	defer rc.mu.Unlock()

	if err != nil {
		rc.state.LastError = err
		return err
	}

	rc.state.Position = pos
	rc.state.LastError = nil
	rc.state.UpdatedAt = now

	// A failed move stays failed until the rotator is seen to move away from
	// where it got stuck. Re-sent commands (e.g. sun tracking) or a target it
	// is already sitting on prove nothing about a broken rotator.
	if rc.state.MoveError != nil {
		azMoved := rc.calculateAzimuthDelta(rc.moveErrorPos.Azimuth, pos.Azimuth)
		elMoved := abs(rc.moveErrorPos.Elevation - pos.Elevation)
		if azMoved > rc.trendThreshold || elMoved > rc.trendThreshold {
			log.Printf("Rotator moving again (%.1f° from where it failed), clearing move error", max(azMoved, elMoved))
			rc.state.MoveError = nil
			rc.state.MoveErrorAt = time.Time{}
		}
	}

	// If position verification is disabled, use simple logic
	if !rc.verifyPosition {
		// Simple mode: just check if we're within tolerance
		if rc.targetPos != nil {
			azDiff := rc.calculateAzimuthDelta(rc.targetPos.Azimuth, pos.Azimuth)
			elDiff := abs(rc.targetPos.Elevation - pos.Elevation)

			if azDiff <= rc.successTolerance && elDiff <= rc.successTolerance {
				rc.state.Moving = false
				rc.targetPos = nil
			} else {
				rc.state.Moving = true
			}
		} else {
			rc.state.Moving = false
		}
		return nil
	}

	// Position verification enabled - use advanced logic
	if rc.targetPos != nil {
		// Add current position to history
		rc.addPositionSample(pos, now)

		// Calculate distance from target
		azDiff := rc.calculateAzimuthDelta(rc.targetPos.Azimuth, pos.Azimuth)
		elDiff := abs(rc.targetPos.Elevation - pos.Elevation)

		// Check if we've reached the target (within success tolerance)
		if azDiff <= rc.successTolerance && elDiff <= rc.successTolerance {
			log.Printf("Rotator reached target: azimuth=%.1f°, elevation=%.1f° (within %.1f°)",
				pos.Azimuth, pos.Elevation, rc.successTolerance)
			rc.finishMove()
			return nil
		}

		// Check how long we've been trying
		elapsed := now.Sub(rc.commandStartTime)

		// Detect if rotator is actually moving
		trend := rc.calculateMovementTrend()

		if trend.IsRealMovement {
			// Rotator is making progress - reset stuck timer
			rc.lastMovementTime = now

			// Only fail if exceeding absolute maximum time
			if elapsed > rc.retryTimeout {
				// Check if we're "close enough" after timeout
				if azDiff <= rc.closeTolerance && elDiff <= rc.closeTolerance {
					log.Printf("Rotator close enough after timeout: %.1f° from target (tolerance: %.1f°)",
						max(azDiff, elDiff), rc.closeTolerance)
					rc.finishMove()
					return nil
				}

				// Still too far - retry
				log.Printf("Rotator timeout after %v, still %.1f° from target", elapsed, max(azDiff, elDiff))
				rc.retryCommand()
			}
		} else {
			// Not moving - check if stuck
			timeSinceMovement := now.Sub(rc.lastMovementTime)

			// Stopped just short of the target. Controllers have their own
			// deadband and won't act on a small correction, so retrying would
			// only burn the retries and end in a false MoveError.
			if timeSinceMovement > rc.settleThreshold && azDiff <= rc.closeTolerance && elDiff <= rc.closeTolerance {
				log.Printf("Rotator settled close to target: %.1f° off (tolerance: %.1f°)",
					max(azDiff, elDiff), rc.closeTolerance)
				rc.finishMove()
				return nil
			}

			if timeSinceMovement > rc.stuckThreshold {
				log.Printf("Rotator stuck (no movement for %v), %.1f° from target", timeSinceMovement, max(azDiff, elDiff))
				rc.retryCommand()
			}
		}
	} else {
		rc.state.Moving = false
	}

	return nil
}

// GetState returns a copy of the current cached state
func (rc *RotatorController) GetState() RotatorState {
	rc.mu.RLock()
	defer rc.mu.RUnlock()

	s := RotatorState{
		Position:    &Position{Azimuth: rc.state.Position.Azimuth, Elevation: rc.state.Position.Elevation},
		Moving:      rc.state.Moving,
		LastError:   rc.state.LastError,
		UpdatedAt:   rc.state.UpdatedAt,
		MoveError:   rc.state.MoveError,
		MoveErrorAt: rc.state.MoveErrorAt,
	}
	if rc.targetPos != nil {
		s.TargetPosition = &Position{Azimuth: rc.targetPos.Azimuth, Elevation: rc.targetPos.Elevation}
	}
	return s
}

// SetPosition sets the rotator position and updates state
func (rc *RotatorController) SetPosition(azimuth, elevation float64) error {
	log.Printf("RotatorController: Requesting position change to azimuth=%.1f°, elevation=%.1f°", azimuth, elevation)

	rc.mu.Lock()
	rc.state.Moving = true
	rc.targetPos = &Position{Azimuth: azimuth, Elevation: elevation}

	// Initialize timers for position verification
	if rc.verifyPosition {
		rc.commandStartTime = time.Now()
		rc.lastMovementTime = time.Now()
		rc.retryCount = 0
		rc.positionHistory = rc.positionHistory[:0] // Clear history
	}
	rc.mu.Unlock()

	err := rc.client.SetPosition(azimuth, elevation)

	rc.mu.Lock()
	if err != nil {
		rc.state.LastError = err
		rc.state.Moving = false
		rc.targetPos = nil
		log.Printf("RotatorController: Position change failed: %v", err)
	} else {
		log.Printf("RotatorController: Position change command sent successfully")
	}
	// Don't set Moving to false here - let UpdateState determine it based on position
	rc.mu.Unlock()

	return err
}

// SetAzimuth sets only the azimuth
func (rc *RotatorController) SetAzimuth(azimuth float64) error {
	log.Printf("RotatorController: Requesting azimuth change to %.1f°", azimuth)

	// Get current elevation for target position
	rc.mu.RLock()
	currentEl := rc.state.Position.Elevation
	rc.mu.RUnlock()

	rc.mu.Lock()
	rc.state.Moving = true
	rc.targetPos = &Position{Azimuth: azimuth, Elevation: currentEl}

	// Initialize timers for position verification
	if rc.verifyPosition {
		rc.commandStartTime = time.Now()
		rc.lastMovementTime = time.Now()
		rc.retryCount = 0
		rc.positionHistory = rc.positionHistory[:0] // Clear history
	}
	rc.mu.Unlock()

	err := rc.client.SetAzimuth(azimuth)

	rc.mu.Lock()
	if err != nil {
		rc.state.LastError = err
		rc.state.Moving = false
		rc.targetPos = nil
		log.Printf("RotatorController: Azimuth change failed: %v", err)
	} else {
		log.Printf("RotatorController: Azimuth change command sent successfully")
	}
	// Don't set Moving to false here - let UpdateState determine it based on position
	rc.mu.Unlock()

	return err
}

// SetElevation sets only the elevation
func (rc *RotatorController) SetElevation(elevation float64) error {
	log.Printf("RotatorController: Requesting elevation change to %.1f°", elevation)

	// Get current azimuth for target position
	rc.mu.RLock()
	currentAz := rc.state.Position.Azimuth
	rc.mu.RUnlock()

	rc.mu.Lock()
	rc.state.Moving = true
	rc.targetPos = &Position{Azimuth: currentAz, Elevation: elevation}
	rc.mu.Unlock()

	err := rc.client.SetElevation(elevation)

	rc.mu.Lock()
	if err != nil {
		rc.state.LastError = err
		rc.state.Moving = false
		rc.targetPos = nil
		log.Printf("RotatorController: Elevation change failed: %v", err)
	} else {
		log.Printf("RotatorController: Elevation change command sent successfully")
	}
	// Don't set Moving to false here - let UpdateState determine it based on position
	rc.mu.Unlock()

	return err
}

// Stop stops the rotator
func (rc *RotatorController) Stop() error {
	err := rc.client.Stop()

	rc.mu.Lock()
	rc.state.Moving = false
	if err != nil {
		rc.state.LastError = err
	}
	rc.mu.Unlock()

	return err
}

// Park parks the rotator
func (rc *RotatorController) Park() error {
	return rc.client.Park()
}

// Helper functions for position verification

// abs returns the absolute value of a float64
func abs(x float64) float64 {
	if x < 0 {
		return -x
	}
	return x
}

// max returns the maximum of two float64 values
func max(a, b float64) float64 {
	if a > b {
		return a
	}
	return b
}

// calculateAzimuthDelta calculates the shortest angular distance between two azimuths
func (rc *RotatorController) calculateAzimuthDelta(from, to float64) float64 {
	delta := abs(to - from)
	// Handle wrap-around (e.g., 359° to 1° = 2°, not 358°)
	if delta > 180 {
		delta = 360 - delta
	}
	return delta
}

// addPositionSample adds a position sample to the history
func (rc *RotatorController) addPositionSample(pos *Position, timestamp time.Time) {
	sample := PositionSample{
		Position:  *pos,
		Timestamp: timestamp,
	}

	rc.positionHistory = append(rc.positionHistory, sample)

	// Keep only recent history
	if len(rc.positionHistory) > rc.historySize {
		rc.positionHistory = rc.positionHistory[1:]
	}
}

// calculateMovementTrend analyzes position history to detect real movement vs jitter
func (rc *RotatorController) calculateMovementTrend() MovementTrend {
	if len(rc.positionHistory) < rc.minSamplesForTrend {
		return MovementTrend{IsRealMovement: false}
	}

	oldest := rc.positionHistory[0]
	newest := rc.positionHistory[len(rc.positionHistory)-1]
	timeSpan := newest.Timestamp.Sub(oldest.Timestamp).Seconds()

	if timeSpan < 1.0 {
		return MovementTrend{IsRealMovement: false}
	}

	// Calculate NET change (start to end)
	netAzChange := rc.calculateAzimuthDelta(oldest.Position.Azimuth, newest.Position.Azimuth)
	netElChange := abs(newest.Position.Elevation - oldest.Position.Elevation)

	// Calculate maximum jitter (oscillation range)
	maxJitter := rc.calculateMaxJitter()

	// Check for consistent direction
	consistentDirection := rc.hasConsistentDirection()

	// Determine if this is real movement or just jitter
	isRealMovement := false

	// Strategy 1: Net change exceeds jitter threshold
	if netAzChange > rc.jitterThreshold || netElChange > rc.jitterThreshold {
		// Strategy 2: Net change shows consistent trend (not oscillating)
		if maxJitter < rc.jitterThreshold {
			// Low jitter + net change = real movement
			isRealMovement = true
		} else if netAzChange > rc.trendThreshold || netElChange > rc.trendThreshold {
			// High jitter but large net change = slow movement with noise
			isRealMovement = true
		}
	}

	// Strategy 3: Check for consistent direction
	if !isRealMovement && consistentDirection {
		isRealMovement = true
	}

	return MovementTrend{
		IsRealMovement:      isRealMovement,
		NetAzimuthChange:    netAzChange,
		NetElevationChange:  netElChange,
		MaxJitter:           maxJitter,
		ConsistentDirection: consistentDirection,
	}
}

// calculateMaxJitter calculates the maximum oscillation range in the position history
func (rc *RotatorController) calculateMaxJitter() float64 {
	if len(rc.positionHistory) < 2 {
		return 0
	}

	var minAz, maxAz, minEl, maxEl float64
	minAz = rc.positionHistory[0].Position.Azimuth
	maxAz = minAz
	minEl = rc.positionHistory[0].Position.Elevation
	maxEl = minEl

	for _, sample := range rc.positionHistory {
		if sample.Position.Azimuth < minAz {
			minAz = sample.Position.Azimuth
		}
		if sample.Position.Azimuth > maxAz {
			maxAz = sample.Position.Azimuth
		}
		if sample.Position.Elevation < minEl {
			minEl = sample.Position.Elevation
		}
		if sample.Position.Elevation > maxEl {
			maxEl = sample.Position.Elevation
		}
	}

	azJitter := maxAz - minAz
	elJitter := maxEl - minEl

	// Handle azimuth wrap-around
	if azJitter > 180 {
		azJitter = 360 - azJitter
	}

	return max(azJitter, elJitter)
}

// hasConsistentDirection checks if movement is consistently in one direction
func (rc *RotatorController) hasConsistentDirection() bool {
	if len(rc.positionHistory) < 3 {
		return false
	}

	// Check if movement is consistently in one direction
	positiveSteps := 0
	negativeSteps := 0

	for i := 1; i < len(rc.positionHistory); i++ {
		prev := rc.positionHistory[i-1].Position.Azimuth
		curr := rc.positionHistory[i].Position.Azimuth
		delta := curr - prev

		// Handle wrap-around
		if delta > 180 {
			delta -= 360
		} else if delta < -180 {
			delta += 360
		}

		if delta > 0.5 {
			positiveSteps++
		} else if delta < -0.5 {
			negativeSteps++
		}
	}

	// Consistent if 80% of steps are in same direction
	totalSteps := positiveSteps + negativeSteps
	if totalSteps == 0 {
		return false
	}

	consistency := float64(max(float64(positiveSteps), float64(negativeSteps))) / float64(totalSteps)
	return consistency > 0.8
}

// finishMove ends tracking of the current target. Callers hold rc.mu.
func (rc *RotatorController) finishMove() {
	rc.state.Moving = false
	rc.targetPos = nil
	rc.retryCount = 0
	rc.positionHistory = rc.positionHistory[:0]
}

// retryCommand retries the position command if within retry limits
func (rc *RotatorController) retryCommand() {
	if rc.retryCount >= rc.maxRetries {
		log.Printf("Rotator: Max retries (%d) reached, giving up on target azimuth=%.1f°, elevation=%.1f°",
			rc.maxRetries, rc.targetPos.Azimuth, rc.targetPos.Elevation)
		rc.state.MoveError = fmt.Errorf("failed to reach %.0f° after %d retries, stuck at %.0f°",
			rc.targetPos.Azimuth, rc.maxRetries, rc.state.Position.Azimuth)
		rc.state.MoveErrorAt = time.Now()
		rc.moveErrorPos = *rc.state.Position
		rc.finishMove()
		return
	}

	rc.retryCount++
	log.Printf("Rotator: Retry %d/%d - Stopping rotator before resending command", rc.retryCount, rc.maxRetries)

	// Clear position history for fresh tracking
	rc.positionHistory = rc.positionHistory[:0]

	// Reset timers
	rc.commandStartTime = time.Now()
	rc.lastMovementTime = time.Now()

	// Save target position
	targetAz := rc.targetPos.Azimuth
	targetEl := rc.targetPos.Elevation

	// Unlock mutex to send commands (avoid deadlock)
	rc.mu.Unlock()

	// IMPORTANT: Send stop command first before reissuing bearing command
	// This ensures the rotator isn't still trying to execute the previous command
	stopErr := rc.client.Stop()
	if stopErr != nil {
		log.Printf("Rotator: Stop command failed during retry: %v", stopErr)
	} else {
		log.Printf("Rotator: Stopped successfully, now resending position command to azimuth=%.1f°, elevation=%.1f°",
			targetAz, targetEl)
	}

	// Small delay to let the rotator settle after stop
	time.Sleep(500 * time.Millisecond)

	// Resend position command
	err := rc.client.SetPosition(targetAz, targetEl)

	// Re-lock mutex
	rc.mu.Lock()

	if err != nil {
		log.Printf("Rotator: Retry command failed: %v", err)
		rc.state.LastError = err
	} else {
		log.Printf("Rotator: Retry command sent successfully")
	}
}

// GetClient returns the underlying rotctl client for direct access
func (rc *RotatorController) GetClient() *RotctlClient {
	return rc.client
}
