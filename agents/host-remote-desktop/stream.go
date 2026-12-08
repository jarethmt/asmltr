package main

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"os/exec"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// The HTTP transport.
//
// This replaced WebRTC outright. The reason is not preference, it is topology: WebRTC needs the two
// peers to find a routable path to each other, and in the real deployment they cannot. The host sat
// on 192.168.2.0/24 and the phone on 192.168.0.0/24 behind ONE public IP, so host-to-host pairs could
// not cross the segments and reflexive-to-reflexive needed the router to hairpin, which it does not.
// Putting both peers on the mesh was not a fix either: a Pangolin Android client is outbound-only and
// nothing can reach it inbound, and the Windows olm client is a singleton already committed to a
// different mesh.
//
// Pangolin's actual model is "sites expose resources, clients consume them". So the agent stops
// trying to be a peer and becomes a plain origin server on localhost, published as a MESH SITE
// RESOURCE. There is no ICE, no STUN, no TURN and no NAT traversal left to fail.
//
// MESH-ONLY, BY POLICY. Fleet remote desktop is never published on a public hostname: a viewer
// must be on the Pangolin network to reach it, full stop. That is why there is no asmltr edge
// proxy for the stream, and why the agent serves the player page itself (see player.go) — the
// mesh resource has to be the page's own origin, or an HTTPS page fetching http://<alias>.mesh
// would be blocked as mixed content.
//
// The cost is one relay hop instead of a direct path. For a remote desktop that is the right trade:
// it is the difference between "works every time" and "works if your router hairpins".

const sessionCookie = "asmltr_rd"

const (
	boxHeaderLen  = 8
	maxBoxSize    = 64 << 20 // a sane ceiling; a fragment is normally tens of KB
	clientBufFrag = 64       // per-viewer fragment queue before we consider them too slow
)

// fragment is one self-contained moof+mdat pair, broadcast to every attached viewer.
type fragment []byte

type viewer struct {
	ch   chan fragment
	done chan struct{}
}

// Streamer owns the ffmpeg process and fans its output out to viewers.
//
// ffmpeg runs only while at least one viewer is attached. An idle agent should not be encoding the
// desktop forever: it is a laptop, and gdigrab plus libx264 is real CPU and real battery.
type Streamer struct {
	cfg        Config
	ffmpegPath string

	mu          sync.Mutex
	viewers     map[*viewer]struct{}
	initSeg     []byte // ftyp+moov: MSE cannot decode a fragment without it, so late joiners get it first
	cmd         *exec.Cmd
	audioCancel context.CancelFunc
	stopping    bool
	gen         int64 // increments per ffmpeg run, so a stale reader cannot clobber a newer one
}

func NewStreamer(cfg Config, ffmpegPath string) *Streamer {
	return &Streamer{cfg: cfg, ffmpegPath: ffmpegPath, viewers: make(map[*viewer]struct{})}
}

// attach registers a viewer and starts ffmpeg if this is the first one. It returns the init segment
// once it is known — a viewer that arrives before ffmpeg has emitted its header waits for it.
func (s *Streamer) attach() (*viewer, []byte, error) {
	v := &viewer{ch: make(chan fragment, clientBufFrag), done: make(chan struct{})}

	s.mu.Lock()
	s.viewers[v] = struct{}{}
	needStart := s.cmd == nil
	s.mu.Unlock()

	if needStart {
		if err := s.start(); err != nil {
			s.detach(v)
			return nil, nil, err
		}
	}

	// Wait for the header. ffmpeg writes ftyp+moov as soon as it has decided the stream format,
	// which on gdigrab is within a frame or two.
	deadline := time.Now().Add(15 * time.Second)
	for {
		s.mu.Lock()
		init := s.initSeg
		s.mu.Unlock()
		if len(init) > 0 {
			return v, init, nil
		}
		if time.Now().After(deadline) {
			s.detach(v)
			return nil, nil, fmt.Errorf("no MP4 init segment after 15s (is ffmpeg producing frames?)")
		}
		time.Sleep(50 * time.Millisecond)
	}
}

func (s *Streamer) detach(v *viewer) {
	s.mu.Lock()
	if _, ok := s.viewers[v]; ok {
		delete(s.viewers, v)
		close(v.done)
	}
	last := len(s.viewers) == 0
	s.mu.Unlock()
	if last {
		s.stop()
	}
}

func (s *Streamer) start() error {
	s.mu.Lock()
	if s.cmd != nil {
		s.mu.Unlock()
		return nil
	}
	args := fmp4FFmpegArgs(s.cfg)
	logf("stream: starting ffmpeg: %s %v", s.ffmpegPath, args)
	cmd := exec.Command(s.ffmpegPath, args...)
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		s.mu.Unlock()
		return err
	}
	// With audio on, ffmpeg's SECOND input is raw PCM on stdin, fed by the WASAPI loopback
	// capture. The capture is tied to the ffmpeg process lifetime: it starts with the encoder
	// and is cancelled when the last viewer leaves, so a laptop with nobody watching is neither
	// encoding video nor holding an audio endpoint open.
	var audioIn io.WriteCloser
	if s.cfg.Audio {
		audioIn, err = cmd.StdinPipe()
		if err != nil {
			s.mu.Unlock()
			return err
		}
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		s.mu.Unlock()
		return err
	}
	if err := cmd.Start(); err != nil {
		s.mu.Unlock()
		return fmt.Errorf("start ffmpeg: %w", err)
	}
	s.cmd = cmd
	s.initSeg = nil
	s.gen++
	gen := s.gen
	if s.audioCancel != nil {
		s.audioCancel()
	}
	var actx context.Context
	actx, s.audioCancel = context.WithCancel(context.Background())
	s.mu.Unlock()

	if audioIn != nil {
		go func() {
			if err := captureSystemAudio(actx, audioIn); err != nil {
				// Audio failing must NOT take the session down — a silent desktop is far
				// better than no desktop. ffmpeg keeps muxing video; the audio track simply
				// stops being fed and the silence padding stops with it.
				logf("audio: capture stopped: %v", err)
			}
		}()
	}

	// ffmpeg's stderr is the only place capture failures surface (a denied desktop, a missing
	// monitor). Losing it is how "connected but no video" stayed mysterious for so long.
	go func() {
		b := make([]byte, 4096)
		for {
			n, err := stderr.Read(b)
			if n > 0 {
				logf("ffmpeg: %s", trimNewlines(string(b[:n])))
			}
			if err != nil {
				return
			}
		}
	}()
	go s.readBoxes(stdout, gen)
	return nil
}

func (s *Streamer) stop() {
	s.mu.Lock()
	cmd := s.cmd
	s.cmd = nil
	s.initSeg = nil
	cancel := s.audioCancel
	s.audioCancel = nil
	s.mu.Unlock()
	if cancel != nil {
		cancel()
	}
	if cmd != nil && cmd.Process != nil {
		logf("stream: no viewers left — stopping ffmpeg")
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
	}
}

// readBoxes walks ffmpeg's MP4 output box by box. Everything before the first `moof` is the init
// segment; from then on each moof is paired with the mdat that follows it and broadcast as one
// fragment. Splitting on box boundaries (rather than on arbitrary read sizes) is what lets a viewer
// join mid-stream: it receives whole fragments, never half of one.
func (s *Streamer) readBoxes(r io.Reader, gen int64) {
	var init []byte
	var pending []byte // a moof awaiting its mdat
	hdr := make([]byte, boxHeaderLen)

	for {
		if _, err := io.ReadFull(r, hdr); err != nil {
			if err != io.EOF {
				logf("stream: box header read ended: %v", err)
			}
			return
		}
		size := int(binary.BigEndian.Uint32(hdr[0:4]))
		typ := string(hdr[4:8])
		if size < boxHeaderLen || size > maxBoxSize {
			logf("stream: implausible box %q size %d — aborting reader", typ, size)
			return
		}
		body := make([]byte, size)
		copy(body, hdr)
		if _, err := io.ReadFull(r, body[boxHeaderLen:]); err != nil {
			logf("stream: truncated %q box: %v", typ, err)
			return
		}

		// A reader from a previous ffmpeg run must not publish into the current one.
		s.mu.Lock()
		stale := gen != s.gen
		s.mu.Unlock()
		if stale {
			return
		}

		switch typ {
		case "moof":
			if init != nil {
				s.mu.Lock()
				if len(s.initSeg) == 0 {
					s.initSeg = init
					logf("stream: init segment ready (%d bytes)", len(init))
				}
				s.mu.Unlock()
				init = nil
			}
			pending = body
		case "mdat":
			if pending != nil {
				s.broadcast(append(pending, body...))
				pending = nil
			}
		default:
			// ftyp / moov / anything else before the first moof belongs to the header.
			if init != nil || len(s.snapshotInit()) == 0 {
				init = append(init, body...)
			}
		}
	}
}

func (s *Streamer) snapshotInit() []byte {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.initSeg
}

// broadcast hands a fragment to every viewer. A viewer whose queue is full is DROPPED rather than
// blocked: one phone on a bad link must not stall the encoder for everyone else, and for live video
// a stalled viewer wants the newest frames anyway, not a backlog.
func (s *Streamer) broadcast(f fragment) {
	s.mu.Lock()
	vs := make([]*viewer, 0, len(s.viewers))
	for v := range s.viewers {
		vs = append(vs, v)
	}
	s.mu.Unlock()
	for _, v := range vs {
		select {
		case v.ch <- f:
		default:
			logf("stream: viewer too slow — dropping it")
			s.detach(v)
		}
	}
}

// ---------------------------------------------------------------------------------------------
// HTTP surface. Bound to localhost; Pangolin's site agent is the only thing that reaches it.
// ---------------------------------------------------------------------------------------------

type HTTPServer struct {
	cfg      Config
	streamer *Streamer
	injector func(controlMsg) // nil on platforms without input injection
	viewers  int64
}

func NewHTTPServer(cfg Config, st *Streamer, injector func(controlMsg)) *HTTPServer {
	return &HTTPServer{cfg: cfg, streamer: st, injector: injector}
}

// authed gates a request on the agent's own device token, in ADDITION to whatever Pangolin
// enforced in front of it. Pangolin is the real gate; this stops anything that reaches the
// localhost port directly (another process on the box, a misconfigured resource) from watching
// the screen or typing into it.
func (h *HTTPServer) authed(r *http.Request) bool {
	if h.cfg.Token == "" {
		return false // no credential means no service, never open-by-default
	}
	if t := r.URL.Query().Get("token"); t != "" {
		return subtleEqual(t, h.cfg.Token)
	}
	// The player page exchanges the query token for this cookie on first load, so the
	// credential stops appearing in the address bar, in history and in any Referer.
	if c, err := r.Cookie(sessionCookie); err == nil && c.Value != "" {
		return subtleEqual(c.Value, h.cfg.Token)
	}
	const pfx = "Bearer "
	if a := r.Header.Get("Authorization"); len(a) > len(pfx) && a[:len(pfx)] == pfx {
		return subtleEqual(a[len(pfx):], h.cfg.Token)
	}
	return false
}

func (h *HTTPServer) Handler() http.Handler {
	mux := http.NewServeMux()

	// The viewer itself. Served from the agent so the mesh resource is the page's own origin —
	// see player.go for why that is the only arrangement that works under the "clients must be on
	// the Pangolin network" rule.
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/" {
			http.NotFound(w, r)
			return
		}
		// A token in the URL is accepted ONCE and immediately moved into an HttpOnly cookie,
		// then the page is reloaded at a clean URL.
		if t := r.URL.Query().Get("token"); t != "" {
			if !subtleEqual(t, h.cfg.Token) {
				http.Error(w, "unauthorized", http.StatusUnauthorized)
				return
			}
			http.SetCookie(w, &http.Cookie{
				Name: sessionCookie, Value: t, Path: "/",
				HttpOnly: true, SameSite: http.SameSiteLaxMode, MaxAge: 12 * 3600,
			})
			http.Redirect(w, r, "/", http.StatusFound)
			return
		}
		if !h.authed(r) {
			http.Error(w, "unauthorized — open this host from the Fleet view", http.StatusUnauthorized)
			return
		}
		name := h.cfg.Name
		if name == "" {
			name = h.cfg.HostID
		}
		// avc1.42E01E = H.264 baseline level 3.0 (what -profile:v baseline produces);
		// mp4a.40.2 = AAC-LC. Only advertise audio when the muxer is actually writing it.
		mime := `video/mp4; codecs="avc1.42E01E"`
		if h.cfg.Audio {
			mime = `video/mp4; codecs="avc1.42E01E,mp4a.40.2"`
		}
		page := strings.ReplaceAll(playerHTML, "__NAME__", htmlEscape(name))
		page = strings.ReplaceAll(page, "__MIME__", mime)
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		_, _ = w.Write([]byte(page))
	})

	mux.HandleFunc("/health", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"ok": true, "host_id": h.cfg.HostID, "name": h.cfg.Name,
			"viewers": atomic.LoadInt64(&h.viewers),
			"control": h.cfg.Control && h.injector != nil,
			"audio":   h.cfg.Audio,
			"capture": h.cfg.CaptureBackend,
		})
	})

	mux.HandleFunc("/stream.mp4", func(w http.ResponseWriter, r *http.Request) {
		if !h.authed(r) {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		v, init, err := h.streamer.attach()
		if err != nil {
			logf("stream: attach failed: %v", err)
			http.Error(w, err.Error(), http.StatusServiceUnavailable)
			return
		}
		defer h.streamer.detach(v)
		atomic.AddInt64(&h.viewers, 1)
		defer atomic.AddInt64(&h.viewers, -1)

		w.Header().Set("Content-Type", "video/mp4")
		w.Header().Set("Cache-Control", "no-store")
		// The response never ends, so it must not be buffered anywhere.
		w.Header().Set("X-Accel-Buffering", "no")
		w.WriteHeader(http.StatusOK)
		flusher, _ := w.(http.Flusher)

		if _, err := w.Write(init); err != nil {
			return
		}
		if flusher != nil {
			flusher.Flush()
		}
		logf("stream: viewer attached (%s)", r.RemoteAddr)
		for {
			select {
			case <-r.Context().Done():
				logf("stream: viewer left (%s)", r.RemoteAddr)
				return
			case <-v.done:
				return
			case f := <-v.ch:
				if _, err := w.Write(f); err != nil {
					return
				}
				if flusher != nil {
					flusher.Flush()
				}
			}
		}
	})

	// Input arrives as a JSON ARRAY, not one event per request. A pointer drag is ~60 events a
	// second; a request each would spend more time on HTTP than on the gesture. The viewer
	// batches per animation frame and posts the batch.
	mux.HandleFunc("/input", func(w http.ResponseWriter, r *http.Request) {
		if !h.authed(r) {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		if r.Method != http.MethodPost {
			http.Error(w, "POST only", http.StatusMethodNotAllowed)
			return
		}
		// Defence in depth: the agent refuses injection unless it was configured for control,
		// regardless of what the caller asks for or what the proxy in front allowed.
		if !h.cfg.Control || h.injector == nil {
			http.Error(w, "control not enabled on this host", http.StatusForbidden)
			return
		}
		var batch []controlMsg
		if err := json.NewDecoder(io.LimitReader(r.Body, 1<<20)).Decode(&batch); err != nil {
			http.Error(w, "bad json: "+err.Error(), http.StatusBadRequest)
			return
		}
		for _, m := range batch {
			h.injector(m)
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"ok":true}`))
	})

	return mux
}

// Listen binds the local HTTP port. 127.0.0.1 ONLY: this is an origin server behind Pangolin, not
// something that should ever be reachable from the LAN.
func (h *HTTPServer) Listen() (net.Listener, error) {
	addr := fmt.Sprintf("127.0.0.1:%d", h.cfg.HTTPPort)
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		return nil, fmt.Errorf("bind %s: %w", addr, err)
	}
	logf("http: serving /stream.mp4 /input /health on %s", addr)
	return ln, nil
}
