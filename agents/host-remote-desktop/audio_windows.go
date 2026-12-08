//go:build windows

package main

import (
	"context"
	"encoding/binary"
	"fmt"
	"io"
	"time"
	"unsafe"

	"github.com/go-ole/go-ole"
	"github.com/moutend/go-wca/pkg/wca"
)

// System-audio capture via WASAPI loopback.
//
// WHY NOT ffmpeg: its Windows audio input is DirectShow, which has no loopback device of its own.
// The usual workaround is to install a virtual cable (`virtual-audio-capturer`, VB-CABLE) — but
// this laptop has ZERO dshow audio devices and both of its `Stereo Mix` endpoints are NOT-PRESENT
// rather than merely disabled, so there was nothing to enable and nothing to capture from. Audio
// was a design requirement, not an optional extra, so the agent captures it itself and installs
// nothing on the host.
//
// WASAPI loopback attaches to the default RENDER endpoint and returns exactly what is being played.
// It is shared-mode, so it does not interrupt or mute anything the user is listening to.
//
// THE SILENCE PROBLEM, which is the thing that actually bites:
// a loopback client receives NO packets while the system is playing nothing at all. If we only
// forwarded what WASAPI handed us, ffmpeg's audio input would stall, the muxer would block waiting
// to interleave, and the VIDEO would stop too — audio silence would look like the stream freezing.
// So the capture loop runs on a clock and emits real silence for any interval the device did not
// fill. The stream therefore always has a continuous audio timeline, playing or not.

// captureSystemAudio writes 48kHz/stereo/s16le PCM to w until ctx is cancelled. It never returns
// a "no audio playing" error: silence is a valid, expected signal.
func captureSystemAudio(ctx context.Context, w io.WriteCloser) error {
	defer w.Close()

	// MTA: the capture loop is not a UI thread and must not depend on a message pump.
	if err := ole.CoInitializeEx(0, ole.COINIT_MULTITHREADED); err != nil {
		return fmt.Errorf("CoInitializeEx: %w", err)
	}
	defer ole.CoUninitialize()

	var enumerator *wca.IMMDeviceEnumerator
	if err := wca.CoCreateInstance(wca.CLSID_MMDeviceEnumerator, 0, wca.CLSCTX_ALL,
		wca.IID_IMMDeviceEnumerator, &enumerator); err != nil {
		return fmt.Errorf("MMDeviceEnumerator: %w", err)
	}
	defer enumerator.Release()

	// eRender + eConsole: the endpoint the user actually hears.
	var device *wca.IMMDevice
	if err := enumerator.GetDefaultAudioEndpoint(wca.ERender, wca.EConsole, &device); err != nil {
		return fmt.Errorf("no default playback device: %w", err)
	}
	defer device.Release()

	var client *wca.IAudioClient
	if err := device.Activate(wca.IID_IAudioClient, wca.CLSCTX_ALL, nil, &client); err != nil {
		return fmt.Errorf("activate IAudioClient: %w", err)
	}
	defer client.Release()

	// Loopback must use the endpoint's OWN mix format; requesting a different one fails with
	// AUDCLNT_E_UNSUPPORTED_FORMAT. Whatever it gives us is resampled below.
	var mixFormat *wca.WAVEFORMATEX
	if err := client.GetMixFormat(&mixFormat); err != nil {
		return fmt.Errorf("GetMixFormat: %w", err)
	}
	defer ole.CoTaskMemFree(uintptr(unsafe.Pointer(mixFormat)))

	srcRate := int(mixFormat.NSamplesPerSec)
	srcCh := int(mixFormat.NChannels)
	srcBits := int(mixFormat.WBitsPerSample)
	// go-wca exports only WAVE_FORMAT_PCM. A shared-mode mix format is in practice either
	// integer PCM or 32-bit IEEE float, and when it is float the tag is EXTENSIBLE (0xFFFE)
	// with the real subtype in a GUID this struct does not expose. "not PCM and 32-bit wide"
	// identifies the float case without needing that GUID.
	srcIsFloat := mixFormat.WFormatTag != wca.WAVE_FORMAT_PCM && srcBits == 32
	logf("audio: endpoint mix format %dHz %dch %dbit (float=%v)", srcRate, srcCh, srcBits, srcIsFloat)

	const refTimesPerSec = 10000000
	if err := client.Initialize(wca.AUDCLNT_SHAREMODE_SHARED,
		wca.AUDCLNT_STREAMFLAGS_LOOPBACK, refTimesPerSec, 0, mixFormat, nil); err != nil {
		return fmt.Errorf("IAudioClient.Initialize (loopback): %w", err)
	}

	var capture *wca.IAudioCaptureClient
	if err := client.GetService(wca.IID_IAudioCaptureClient, &capture); err != nil {
		return fmt.Errorf("GetService(IAudioCaptureClient): %w", err)
	}
	defer capture.Release()

	if err := client.Start(); err != nil {
		return fmt.Errorf("IAudioClient.Start: %w", err)
	}
	defer client.Stop()
	logf("audio: WASAPI loopback capturing the default playback endpoint")

	tick := time.NewTicker(audioTickMs * time.Millisecond)
	defer tick.Stop()

	// The silence budget: how many output frames SHOULD have been emitted by now, versus how
	// many we actually emitted. The difference is padded with zeroes.
	start := time.Now()
	var emitted int64

	for {
		select {
		case <-ctx.Done():
			return nil
		case <-tick.C:
		}

		// Drain every packet the endpoint currently holds.
		for {
			var avail uint32
			if err := capture.GetNextPacketSize(&avail); err != nil || avail == 0 {
				break
			}
			var data *byte
			var frames, flags uint32
			var pos, qpc uint64
			if err := capture.GetBuffer(&data, &frames, &flags, &pos, &qpc); err != nil {
				break
			}
			if frames > 0 {
				var pcm []byte
				// AUDCLNT_BUFFERFLAGS_SILENT means "the buffer contents are not meaningful" —
				// the pointer may hold stale audio, so it must be treated as zeroes rather
				// than forwarded, or you get a loop of whatever played last.
				if flags&wca.AUDCLNT_BUFFERFLAGS_SILENT != 0 {
					pcm = make([]byte, int(frames)*audioFrameBytes*audioSampleRate/maxInt(srcRate, 1))
				} else {
					src := unsafe.Slice(data, int(frames)*srcCh*srcBits/8)
					pcm = convertPCM(src, srcRate, srcCh, srcBits, srcIsFloat)
				}
				if len(pcm) > 0 {
					if _, err := w.Write(pcm); err != nil {
						return nil // ffmpeg went away; not an error worth shouting about
					}
					emitted += int64(len(pcm) / audioFrameBytes)
				}
			}
			if err := capture.ReleaseBuffer(frames); err != nil {
				break
			}
		}

		// Top up with real silence so the audio timeline never stalls. See the comment above:
		// without this, a quiet desktop freezes the whole stream, video included.
		want := int64(time.Since(start).Seconds() * audioSampleRate)
		if gap := want - emitted; gap > 0 {
			// Cap a single top-up so a scheduling hiccup cannot dump seconds of silence at once.
			if gap > audioSampleRate/2 {
				gap = audioSampleRate / 2
				emitted = want - gap
			}
			sil := make([]byte, gap*audioFrameBytes)
			if _, err := w.Write(sil); err != nil {
				return nil
			}
			emitted += gap
		}
	}
}

// convertPCM normalises whatever the endpoint mixes at (commonly 32-bit float, 44.1 or 48kHz,
// 2..8 channels) into the 48kHz stereo s16le that ffmpeg is told to expect.
//
// The resampler is nearest-sample and the downmix is a plain average of the first two channels.
// That is deliberate: this is desktop audio for a remote session, the destination is a phone
// speaker or earbuds, and a correct polyphase resampler here would cost more than it is worth.
// If it ever needs to be better, the honest fix is to hand ffmpeg the native format and let its
// aresample filter do it, not to hand-roll a better one here.
func convertPCM(src []byte, srcRate, srcCh, srcBits int, isFloat bool) []byte {
	if srcCh <= 0 || srcBits <= 0 || srcRate <= 0 {
		return nil
	}
	frameBytes := srcCh * srcBits / 8
	nFrames := len(src) / frameBytes
	if nFrames == 0 {
		return nil
	}
	outFrames := nFrames * audioSampleRate / srcRate
	out := make([]byte, outFrames*audioFrameBytes)

	sampleAt := func(frame, ch int) float64 {
		off := frame*frameBytes + ch*srcBits/8
		if off+srcBits/8 > len(src) {
			return 0
		}
		switch {
		case isFloat && srcBits == 32:
			bits := binary.LittleEndian.Uint32(src[off:])
			return float64(math32frombits(bits))
		case srcBits == 16:
			return float64(int16(binary.LittleEndian.Uint16(src[off:]))) / 32768
		case srcBits == 32:
			return float64(int32(binary.LittleEndian.Uint32(src[off:]))) / 2147483648
		default:
			return 0
		}
	}

	for i := 0; i < outFrames; i++ {
		s := i * srcRate / audioSampleRate
		if s >= nFrames {
			s = nFrames - 1
		}
		var l, r float64
		if srcCh == 1 {
			l = sampleAt(s, 0)
			r = l
		} else {
			l = sampleAt(s, 0)
			r = sampleAt(s, 1)
		}
		binary.LittleEndian.PutUint16(out[i*4:], uint16(clamp16(l)))
		binary.LittleEndian.PutUint16(out[i*4+2:], uint16(clamp16(r)))
	}
	return out
}

func clamp16(v float64) int16 {
	s := v * 32767
	if s > 32767 {
		return 32767
	}
	if s < -32768 {
		return -32768
	}
	return int16(s)
}

func math32frombits(b uint32) float32 { return *(*float32)(unsafe.Pointer(&b)) }

func maxInt(a, b int) int {
	if a > b {
		return a
	}
	return b
}
