//go:build !windows

package main

import (
	"context"
	"fmt"
	"io"
)

// Loopback capture is implemented for Windows only; see audio_windows.go. On any other platform
// the agent refuses to claim audio rather than silently streaming nothing.
func captureSystemAudio(_ context.Context, w io.WriteCloser) error {
	w.Close()
	return fmt.Errorf("system-audio loopback capture is not implemented on this platform")
}
