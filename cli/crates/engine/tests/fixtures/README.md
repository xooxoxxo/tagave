# Test fixtures

One-second sines from ffmpeg's `sine` source (licence-free, generated). Made
once on macOS with ffmpeg 9.1 and `afconvert`, the macOS encoder that writes
the `iTunSMPB` gapless tag (ffmpeg cannot write it). `S` stands for
`-hide_banner -nostdin -f lavfi -i`.

| File | Commands |
| --- | --- |
| `sine.flac` | `ffmpeg S "sine=frequency=1000:sample_rate=44100:duration=1" -ac 2 -sample_fmt s16 sine.flac` |
| `sine.wav` | `ffmpeg S "sine=frequency=1000:sample_rate=48000:duration=1" -ac 1 -c:a pcm_s16le sine.wav` |
| `sine.mp3` | `ffmpeg S "sine=frequency=1000:sample_rate=44100:duration=1" -ac 2 -c:a libmp3lame -b:a 128k sine.mp3` |
| `sine-alac.m4a` | `ffmpeg S "sine=frequency=1000:sample_rate=48000:duration=1" -ac 2 -c:a alac sine-alac.m4a` |
| `sine.opus` | `ffmpeg S "sine=frequency=1000:sample_rate=48000:duration=1" -ac 2 -c:a libopus -b:a 96k sine.opus` |
| `sine-aac.m4a` | `ffmpeg S "sine=frequency=1000:sample_rate=44100:duration=1" -ac 2 aac.wav`<br>`afconvert -f m4af -d aac -b 128000 aac.wav sine-aac.m4a` |
| `gapless-aac-1.m4a` | `ffmpeg S "sine=frequency=441.7:sample_rate=44100:duration=2" -ac 2 -af atrim=0:1 g1.wav`<br>`afconvert -f m4af -d aac -b 128000 g1.wav gapless-aac-1.m4a` |
| `gapless-aac-2.m4a` | `ffmpeg S "sine=frequency=441.7:sample_rate=44100:duration=2" -ac 2 -af atrim=1:2 g2.wav`<br>`afconvert -f m4af -d aac -b 128000 g2.wav gapless-aac-2.m4a` |
| `gapless-alac-1.m4a` | `g1.wav` as above, then `afconvert -f m4af -d alac g1.wav gapless-alac-1.m4a` |
| `gapless-alac-2.m4a` | `g2.wav` as above, then `afconvert -f m4af -d alac g2.wav gapless-alac-2.m4a` |
| `gapless-aac-elst-1.m4a` | `g1.wav` as above, then `ffmpeg -hide_banner -nostdin -i g1.wav -c:a aac -b:a 128k gapless-aac-elst-1.m4a` |
| `gapless-aac-elst-2.m4a` | `g2.wav` as above, then `ffmpeg -hide_banner -nostdin -i g2.wav -c:a aac -b:a 128k gapless-aac-elst-2.m4a` |

The gapless pairs are one 441.7 Hz sine cut at one second: 441.7 is not a
whole number of cycles per second, so the cut lands mid-cycle and a join
that is off by a frame shows. The afconvert AAC files carry `iTunSMPB` delay
2112, padding 892, length 44100; the gapless ALAC files carry delay 0,
padding 956, length 44100. The `-elst` files are ffmpeg's AAC: no
`iTunSMPB`, an edit list with `media_time` 1024 and a one-second segment
(padding 956 from the 46080-frame `mdhd` duration).
