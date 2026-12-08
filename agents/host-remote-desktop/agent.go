package main

import (
	"context"
	"crypto/subtle"
	"net/http"
	"strings"
)

// Agent ties the pieces together: it registers with the asmltr broker so the Fleet knows the host
// is alive and viewers can discover it, and it serves the desktop over local HTTP for Pangolin to
// proxy. It holds no peer connection and performs no NAT traversal; see stream.go for why.
type Agent struct {
	cfg        Config
	ffmpegPath string
	streamer   *Streamer
	httpSrv    *HTTPServer
	sig        *Signaling
}

func NewAgent(cfg Config) (*Agent, error) {
	ffmpegPath, err := ensureFFmpeg(cfg)
	if err != nil {
		return nil, err
	}
	st := NewStreamer(cfg, ffmpegPath)

	// Injection is wired only when the host is configured for control AND the platform supports
	// it. A nil injector makes /input answer 403 rather than silently accepting and discarding.
	var injector func(controlMsg)
	if cfg.Control {
		injector = func(m controlMsg) {
			if err := injectControl(&m); err != nil {
				logf("input: %v", err)
			}
		}
	}

	a := &Agent{cfg: cfg, ffmpegPath: ffmpegPath, streamer: st, httpSrv: NewHTTPServer(cfg, st, injector)}
	// The broker still owns discovery, trust and liveness. All that was removed is SDP/ICE relay:
	// there is no session to negotiate now, so an offer_request is simply not something a host
	// answers any more.
	a.sig = NewSignaling(cfg, a.onSignal)
	return a, nil
}

func (a *Agent) onSignal(msg signalMsg) {
	switch msg.Type {
	case "offer_request", "sdp", "ice":
		// A viewer still running the old WebRTC client. Say so plainly once per message rather
		// than ignoring it, because silence here is exactly what made the previous failures
		// so hard to read.
		logf("ignoring legacy WebRTC message %q (session %s) — this host serves HTTP; update the viewer",
			msg.Type, msg.SessionID)
	case "bye":
		// nothing to tear down: viewers come and go on the HTTP stream itself
	}
}

// Run serves HTTP and holds the broker registration open until ctx is cancelled.
func (a *Agent) Run(ctx context.Context) error {
	ln, err := a.httpSrv.Listen()
	if err != nil {
		return err
	}
	srv := &http.Server{Handler: a.httpSrv.Handler()}
	go func() {
		if err := srv.Serve(ln); err != nil && err != http.ErrServerClosed {
			logf("http server stopped: %v", err)
		}
	}()
	go func() {
		<-ctx.Done()
		_ = srv.Close()
		a.streamer.stop()
	}()
	return a.sig.Run(ctx)
}

// subtleEqual is a constant-time token comparison. The stream token gates watching someone's
// screen and typing on their keyboard; a timing-variable compare is not appropriate for that.
func subtleEqual(a, b string) bool {
	return subtle.ConstantTimeCompare([]byte(a), []byte(b)) == 1
}

func trimNewlines(s string) string { return strings.Trim(s, "\r\n \t") }

// htmlEscape covers the only untrusted value interpolated into the player: the host's display
// name, which an operator chose. Small, but a name is still data and the page is still HTML.
func htmlEscape(s string) string {
	r := strings.NewReplacer("&", "&amp;", "<", "&lt;", ">", "&gt;", `"`, "&quot;", "'", "&#39;")
	return r.Replace(s)
}
