package main

import (
	"fmt"
	"strings"
)

// fmp4FFmpegArgs builds the ffmpeg command line for the Pangolin-proxied HTTP transport: one
// process that captures the desktop and emits **fragmented MP4** on stdout, playable directly by
// a browser through Media Source Extensions.
//
// Why fMP4 rather than the raw Annex-B H.264 the old WebRTC path used: WebRTC needed an
// elementary stream it could packetize itself. Over HTTP the browser needs a container, and
// fMP4 is the only one every browser can append to a SourceBuffer incrementally.
//
// The movflags are the whole trick:
//
//	empty_moov              - write a playable header before any frame exists (a live stream has
//	                          no duration, so a normal moov can never be written)
//	frag_keyframe           - start a new fragment at each keyframe
//	default_base_moof       - required for MSE; offsets become relative to the fragment.
//	                          NOTE the name: the FLAG is `default_base_moof` even though the
//	                          atom bit it sets is called "default-base-is-moof". Writing the
//	                          latter makes ffmpeg reject the ENTIRE movflags string and emit
//	                          nothing — indistinguishable from a capture failure.
//	omit_tfhd_offset        - keeps fragments self-contained (no absolute file offsets)
//
// frag_duration caps fragment length so latency is bounded by the fragment, not the keyframe
// interval: without it a viewer waits up to a full GOP before the first frame appears.
func fmp4FFmpegArgs(cfg Config) []string {
	fps := cfg.Framerate
	// gdigrab/ddagrab are live sources with no rate to estimate, so the default probe is
	// pure startup delay (and emits "not enough frames to estimate rate").
	args := []string{"-hide_banner", "-loglevel", "warning",
		"-probesize", "32", "-analyzeduration", "0", "-fflags", "+nobuffer"}
	switch strings.ToLower(cfg.CaptureBackend) {
	case "ddagrab":
		args = append(args,
			"-f", "lavfi",
			"-i", fmt.Sprintf("ddagrab=output_idx=%d:framerate=%d", cfg.OutputIndex, fps),
			"-vf", "hwdownload,format=bgra")
	default: // gdigrab: captures every frame including a static desktop. See config.go.
		args = append(args,
			"-f", "gdigrab",
			"-framerate", itoa(fps),
			"-i", "desktop")
	}
	args = append(args,
		"-c:v", "libx264",
		"-preset", "ultrafast",
		"-tune", "zerolatency",
		"-profile:v", "baseline",
		"-pix_fmt", "yuv420p",
		"-g", itoa(fps*2),
		"-b:v", nonEmpty(cfg.VideoBitrate, "8M"),
		"-maxrate", nonEmpty(cfg.VideoBitrate, "8M"),
		"-bufsize", "1M",
		"-bf", "0",
		"-an", // no audio track yet; without this the muxer waits on a stream that never comes
		"-f", "mp4",
		"-movflags", "+frag_keyframe+empty_moov+default_base_moof+omit_tfhd_offset",
		"-frag_duration", "100000", // 100ms - bounds latency by fragment, not keyframe interval
		"-flush_packets", "1",
		"pipe:1")
	return args
}

func itoa(n int) string { return fmt.Sprintf("%d", n) }

func nonEmpty(v, def string) string {
	if strings.TrimSpace(v) == "" {
		return def
	}
	return v
}

func max(a, b int) int {
	if a > b {
		return a
	}
	return b
}
